use crate::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

const CHANNEL: &str =
    "https://github.com/zhengmour/clash-verge-rev/releases/download/traffic-capture-updater/capture-update.json";
const REPO_ASSETS: &str = "https://github.com/zhengmour/clash-verge-rev/releases/download";
const MANIFEST: &str = "capture-update.json";
const MAX_BINARY: u64 = 32 * 1024 * 1024;
const MAX_MANIFEST: u64 = 64 * 1024;
const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
const CHILD: &str = "VERGE_TRAFFIC_CAPTURE_CHILD";

pub const SNIFFNET_VERSION: &str = match option_env!("SNIFFNET_UPSTREAM_VERSION") {
    Some(value) => value,
    None => "1.6.0",
};

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct Manifest {
    component: String,
    version: String,
    sha256: String,
}

fn version(value: &str) -> Option<(u64, u64, u64)> {
    let mut fields = value.split('.');
    let parts = (
        fields.next()?.parse().ok()?,
        fields.next()?.parse().ok()?,
        fields.next()?.parse().ok()?,
    );
    if fields.next().is_some() {
        return None;
    }
    Some(parts)
}

fn manifest(envelope: &[u8], key: &PublicKey) -> Result<Manifest> {
    let envelope: Envelope = serde_json::from_slice(envelope)?;
    let payload = STANDARD.decode(envelope.payload)?;
    let signature = String::from_utf8(STANDARD.decode(envelope.signature.trim())?)?;
    key.verify(&payload, &Signature::decode(&signature)?, false)?;
    let manifest: Manifest = serde_json::from_slice(&payload)?;
    if manifest.component != "verge-traffic-capture-windows-x64"
        || version(&manifest.version).ok_or("Invalid Sniffnet version")?
            <= version(SNIFFNET_VERSION).ok_or("Invalid bundled version")?
        || manifest.sha256.len() != 64
        || !manifest.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Component manifest does not describe a newer Windows capture build".into());
    }
    Ok(manifest)
}

fn binary_path(directory: &Path, manifest: &Manifest) -> PathBuf {
    directory.join(format!("capture-{}-{}.exe", manifest.version, manifest.sha256))
}

fn matches_digest(binary: &[u8], manifest: &Manifest) -> bool {
    format!("{:x}", Sha256::digest(binary)) == manifest.sha256
}

fn bounded_read(path: &Path, max: u64) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut data = Vec::new();
    fs::File::open(path)?.take(max + 1).read_to_end(&mut data)?;
    if data.len() as u64 > max {
        return Err("Capture update file exceeds its limit".into());
    }
    Ok(data)
}

fn cached(directory: &Path, key: &PublicKey) -> Result<(Manifest, PathBuf)> {
    let metadata = manifest(&bounded_read(&directory.join(MANIFEST), MAX_MANIFEST)?, key)?;
    let path = binary_path(directory, &metadata);
    if !matches_digest(&bounded_read(&path, MAX_BINARY)?, &metadata) {
        return Err("Capture component hash mismatch".into());
    }
    Ok((metadata, path))
}

fn fetch(agent: &ureq::Agent, url: &str, limit: u64) -> Result<Vec<u8>> {
    Ok(agent
        .get(url)
        .call()?
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()?)
}

fn save(directory: &Path, name: &Path, data: &[u8]) -> Result<()> {
    let temporary = directory.join(format!(".download-{}-{}", std::process::id(), crate::now_millis()?));
    fs::write(&temporary, data)?;
    if let Err(error) = fs::rename(&temporary, name) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    Ok(())
}

fn check(directory: &Path, key: &PublicKey) -> Result<()> {
    let marker = directory.join("last-check");
    if fs::metadata(&marker)
        .and_then(|file| file.modified())
        .ok()
        .and_then(|date| date.elapsed().ok())
        .is_some_and(|age| age < CHECK_EVERY)
    {
        return Ok(());
    }
    fs::create_dir_all(directory)?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .into();
    let envelope = fetch(&agent, CHANNEL, MAX_MANIFEST)?;
    let remote = manifest(&envelope, key)?;
    if let Ok((current, _)) = cached(directory, key)
        && version(&remote.version) <= version(&current.version)
    {
        return Ok(());
    }
    let url = format!(
        "{REPO_ASSETS}/traffic-capture-v{}/verge-traffic-capture.exe",
        remote.version
    );
    let binary = fetch(&agent, &url, MAX_BINARY)?;
    if !matches_digest(&binary, &remote) {
        return Err("Downloaded capture component hash mismatch".into());
    }

    save(directory, &binary_path(directory, &remote), &binary)?;
    save(directory, &directory.join(MANIFEST), &envelope)?;
    fs::write(marker, [])?;
    Ok(())
}

pub fn run_cached(arguments: &[String]) -> Option<Result<()>> {
    if !cfg!(windows) || std::env::var_os(CHILD).is_some() {
        return None;
    }
    let directory = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
        .join("io.github.clash-verge-rev.clash-verge-rev")
        .join("traffic-capture");
    let encoded = option_env!("TRAFFIC_UPDATER_PUBLIC_KEY")?.trim();
    let decoded = String::from_utf8(STANDARD.decode(encoded).ok()?).ok()?;
    let key = PublicKey::decode(&decoded).ok()?;
    let candidate = cached(&directory, &key).ok();

    if matches!(arguments.first().map(String::as_str), Some("capture" | "ipfix")) {
        std::thread::spawn(move || {
            // A failed component check must not interrupt collection.
            let result = check(&directory, &key);
            if result.is_err() {
                let _ = fs::write(directory.join("last-check"), []);
            }
        });
    }

    let (_, path) = candidate?;
    let mut program = Command::new(path);
    program.args(arguments).env(CHILD, "1").stdin(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        program.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = program.spawn().ok()?;
    Some((|| {
        // Keep the pipe open so stopping the launcher also stops the delegated collector.
        let _keep_alive = child.stdin.take();
        let result = child.wait()?;
        if !result.success() {
            return Err(format!("Capture component exited with {result}").into());
        }
        Ok(())
    })())
}

pub fn watch_parent() {
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    std::thread::spawn(|| {
        use io::Read;
        let mut buffer = [0; 1];
        let _ = io::stdin().read(&mut buffer);
        std::process::exit(0);
    });
}
