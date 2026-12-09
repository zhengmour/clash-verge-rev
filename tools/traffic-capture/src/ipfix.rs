use super::{DISPLAY_FLOWS, Flow, FlowKey, MAX_FLOWS, Result, Sample, now_millis, write_json};
use netflow_parser::variable_versions::{
    field_value::FieldValue,
    ipfix::{
        FlowSetBody,
        lookup::{IANAIPFixField, IPFixField},
    },
};
use netflow_parser::{AutoScopedParser, NetflowPacket};
use std::{
    collections::{HashMap, VecDeque},
    io::{ErrorKind, Write},
    net::{IpAddr, SocketAddr, UdpSocket},
    time::{Duration, Instant},
};

const RECENT_MESSAGES: usize = 256;

fn field_address(value: FieldValue) -> Option<IpAddr> {
    match value {
        FieldValue::Ip4Addr(ip) => Some(ip.into()),
        FieldValue::Ip6Addr(ip) => Some(ip.into()),
        _ => None,
    }
}

fn extract_flow(
    fields: impl IntoIterator<Item = (IPFixField, FieldValue)>,
    exporter: IpAddr,
    domain: u32,
) -> Option<Flow> {
    use IANAIPFixField::*;
    let mut source = None;
    let mut destination = None;
    let mut source_port = None;
    let mut destination_port = None;
    let mut protocol = String::new();
    let mut bytes = None;
    for (field, value) in fields {
        let IPFixField::IANA(field) = field else { continue };
        match (field, value) {
            (SourceIpv4address | SourceIpv6address, value) => source = field_address(value).or(source),
            (DestinationIpv4address | DestinationIpv6address, value) => {
                destination = field_address(value).or(destination)
            }
            (SourceTransportPort, FieldValue::DataNumber(number)) => source_port = number.as_u16(),
            (DestinationTransportPort, FieldValue::DataNumber(number)) => destination_port = number.as_u16(),
            (ProtocolIdentifier, FieldValue::ProtocolType(value)) => protocol = format!("{value:?}"),
            (ProtocolIdentifier, FieldValue::DataNumber(value)) => protocol = format!("{:?}", value.as_u8()?),
            (OctetDeltaCount, FieldValue::DataNumber(number)) => bytes = number.as_u64(),
            _ => {}
        }
    }
    Some(Flow {
        key: FlowKey {
            source: source?,
            destination: destination?,
            source_port,
            destination_port,
            protocol,
            direction: "other",
            exporter: Some(format!("{exporter} / {domain}")),
        },
        bytes: bytes?,
    })
}

pub(super) fn collect(bind: &str, exporter: &str, output: &mut impl Write) -> Result<()> {
    let socket = UdpSocket::bind(bind.parse::<SocketAddr>()?)?;
    let exporter = exporter.parse::<IpAddr>()?;
    socket.set_read_timeout(Some(Duration::from_millis(200)))?;
    let mut parser = AutoScopedParser::new().with_max_sources(16)?;
    let mut recent = VecDeque::new();
    let mut buffer = [0_u8; 65_535];
    let mut totals = HashMap::<FlowKey, u64>::new();
    let mut interval = Instant::now();
    let mut total_bytes = 0_u64;
    loop {
        match socket.recv_from(&mut buffer) {
            Ok((size, peer)) if peer.ip() == exporter && size >= 16 && buffer[..2] == [0, 10] => {
                for packet in parser.parse_from_source(peer, &buffer[..size]).packets {
                    let NetflowPacket::IPFix(packet) = packet else { continue };
                    let domain = packet.header.observation_domain_id;
                    let key = (domain, packet.header.export_time, packet.header.sequence_number);
                    let mut saw_data = false;
                    let duplicate = recent.contains(&key);
                    for set in packet.flowsets {
                        let FlowSetBody::Data(data) = set.body else { continue };
                        if duplicate || data.fields.is_empty() {
                            continue;
                        }
                        saw_data = true;
                        for record in data.fields {
                            let Some(flow) = extract_flow(record, exporter, domain) else {
                                continue;
                            };
                            total_bytes = total_bytes.saturating_add(flow.bytes);
                            if totals.len() < MAX_FLOWS || totals.contains_key(&flow.key) {
                                let bytes = totals.entry(flow.key).or_default();
                                *bytes = bytes.saturating_add(flow.bytes);
                            }
                        }
                    }
                    if saw_data {
                        recent.push_back(key);
                        if recent.len() > RECENT_MESSAGES {
                            recent.pop_front();
                        }
                    }
                }
            }
            Err(error) if !matches!(error.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {
                return Err(error.into());
            }
            _ => {}
        }

        if interval.elapsed() >= Duration::from_secs(1) {
            let mut flows: Vec<_> = totals.drain().map(|(key, bytes)| Flow { key, bytes }).collect();
            flows.sort_unstable_by_key(|flow| std::cmp::Reverse(flow.bytes));
            flows.truncate(DISPLAY_FLOWS);
            write_json(
                output,
                &Sample {
                    sniffnet_version: crate::updates::SNIFFNET_VERSION,
                    timestamp: now_millis()?,
                    bytes: total_bytes,
                    dropped_packets: None,
                    flows,
                },
            )?;
            total_bytes = 0;
            interval = Instant::now();
        }
    }
}
