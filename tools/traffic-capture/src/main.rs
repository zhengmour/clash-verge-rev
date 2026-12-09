mod ipfix;
mod updates;

use pcap::{Capture, Device, Error};
use serde::Serialize;
use sniffnet_packet_parser::{LinkType, ParsedPacket};
use std::{
    collections::HashMap,
    io::{self, BufWriter, Write},
    net::IpAddr,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const MAX_FLOWS: usize = 4096;
const DISPLAY_FLOWS: usize = 25;

#[derive(Serialize)]
struct Adapter {
    name: String,
    description: Option<String>,
}

#[derive(Serialize, Hash, PartialEq, Eq)]
struct FlowKey {
    source: IpAddr,
    destination: IpAddr,
    source_port: Option<u16>,
    destination_port: Option<u16>,
    protocol: String,
    direction: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    exporter: Option<String>,
}

#[derive(Serialize)]
struct Flow {
    #[serde(flatten)]
    key: FlowKey,
    bytes: u64,
}

#[derive(Serialize)]
struct Sample {
    sniffnet_version: &'static str,
    timestamp: u64,
    bytes: u64,
    dropped_packets: Option<u32>,
    flows: Vec<Flow>,
}

fn write_json(output: &mut impl Write, message: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *output, message)?;
    writeln!(output)?;
    output.flush()?;
    Ok(())
}

fn capture(adapter: &str, output: &mut impl Write) -> Result<()> {
    let device = Device::list()?
        .into_iter()
        .find(|device| device.name == adapter)
        .ok_or("The selected adapter is unavailable")?;
    let local: Vec<_> = device.addresses.iter().map(|address| address.addr).collect();
    // A short snapshot keeps headers available without retaining payload contents.
    let mut capture = Capture::from_device(device)?
        .snaplen(192)
        .timeout(250)
        .promisc(false)
        .open()?
        .setnonblock()?;
    let link = LinkType::from_pcap(capture.get_datalink());
    if !link.is_supported() {
        return Err(format!("Unsupported link type: {}", link.description()).into());
    }
    let mut flows = HashMap::<FlowKey, u64>::new();
    let mut total = 0_u64;
    let mut started = Instant::now();
    let mut last_dropped = None;
    loop {
        match capture.next_packet() {
            Ok(packet) => {
                let bytes = u64::from(packet.header.len);
                total = total.saturating_add(bytes);
                if let Some(header) = ParsedPacket::from_bytes(packet.data, link) {
                    let source = header.net_info.src_ip;
                    let destination = header.net_info.dst_ip;
                    let direction = match (local.contains(&source), local.contains(&destination)) {
                        (true, false) => "out",
                        (false, true) => "in",
                        (true, true) => "local",
                        _ => "other",
                    };
                    let key = FlowKey {
                        source,
                        destination,
                        source_port: header.transport_info.src_port,
                        destination_port: header.transport_info.dst_port,
                        protocol: format!("{:?}", header.transport_info.protocol),
                        direction,
                        exporter: None,
                    };
                    if flows.len() < MAX_FLOWS || flows.contains_key(&key) {
                        let count = flows.entry(key).or_default();
                        *count = count.saturating_add(bytes);
                    }
                }
            }
            Err(Error::TimeoutExpired) | Err(Error::NoMorePackets) => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(error.into()),
        }

        if started.elapsed() >= Duration::from_secs(1) {
            let mut largest: Vec<_> = flows.drain().map(|(key, bytes)| Flow { key, bytes }).collect();
            largest.sort_unstable_by_key(|flow| std::cmp::Reverse(flow.bytes));
            largest.truncate(DISPLAY_FLOWS);
            let dropped = capture.stats().ok().map(|stats| stats.dropped);
            let sample = Sample {
                sniffnet_version: updates::SNIFFNET_VERSION,
                timestamp: now_millis()?,
                bytes: total,
                dropped_packets: dropped.zip(last_dropped).map(|(now, last)| now.saturating_sub(last)),
                flows: largest,
            };
            write_json(output, &sample)?;
            last_dropped = dropped;
            total = 0;
            started = Instant::now();
        }
    }
}

fn now_millis() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis().try_into()?)
}

fn main() -> Result<()> {
    let arguments: Vec<_> = std::env::args().skip(1).collect();
    updates::watch_parent();
    if let Some(result) = updates::run_cached(&arguments) {
        return result;
    }
    let mut output = BufWriter::new(io::stdout().lock());
    match arguments.as_slice() {
        [command] if command == "adapters" => {
            let adapters: Vec<_> = Device::list()?
                .into_iter()
                .map(|device| Adapter {
                    name: device.name,
                    description: device.desc,
                })
                .collect();
            write_json(&mut output, &adapters)
        }
        [command, adapter, extra] if command == "capture" && extra == "-" => capture(adapter, &mut output),
        [command, bind, exporter] if command == "ipfix" => ipfix::collect(bind, exporter, &mut output),
        _ => Err("Usage: verge-traffic-capture adapters | capture <adapter> - | ipfix <bind> <exporter-ip>".into()),
    }
}
