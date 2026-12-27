use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant, SystemTime},
};

use anyhow::{Context, Result, anyhow, bail};
use tauri::{AppHandle, Emitter, State};
use tokio::{fs, process::Command, sync::Mutex, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use crate::{
    mpv,
    settings::get_settings,
    sql,
    types::{AppState, Channel, ChannelHttpHeaders, CustomChannel, NetworkInfo},
    utils::{bin_start_error, get_bin, header_value, serialize_to_file},
};

const WAN_IP_API: &str = "https://api.ipify.org";
const FFMPEG_BIN_NAME: &str = "ffmpeg";
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;
/// How long the provider may send nothing before the channel counts as dropped, in
/// microseconds.
const STALL_TIMEOUT: &str = "15000000";
/// A channel that played this long before it dropped is opened again right away.
const STEADY: Duration = Duration::from_secs(10);
/// How many times in a row a channel that dropped may fail to open.
const MAX_FAILURES: usize = 10;

/// The running re-stream. There is one at most: they would share a port and a folder.
static RUNNING: std::sync::Mutex<Option<Running>> = std::sync::Mutex::new(None);

#[derive(Clone, Default)]
struct Running {
    /// Cancel to stop it.
    stop: CancellationToken,
    /// Cancelled once ffmpeg has ended.
    finished: CancellationToken,
}

/// Marks the re-stream as over when start_restream returns, however it does.
struct RunningGuard(Running);

impl RunningGuard {
    /// Stops the re-stream that is still running, if any, and takes its place.
    async fn new() -> Self {
        loop {
            let old = {
                let mut current = RUNNING.lock().unwrap();
                match current.as_ref() {
                    Some(old) => old.clone(),
                    None => {
                        let running = Running::default();
                        *current = Some(running.clone());
                        return Self(running);
                    }
                }
            };
            old.stop.cancel();
            old.finished.cancelled().await;
        }
    }
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        *RUNNING.lock().unwrap() = None;
        self.0.finished.cancel();
    }
}

/// ffmpeg's options for re-streaming this channel, and others to try when those fail.
fn ffmpeg_args(channel: Channel, playlist: &Path) -> Result<Vec<Vec<String>>> {
    let headers = sql::get_channel_headers_by_id(channel.id.context("no channel id")?)?;
    let stream_user_agent = channel
        .source_id
        .and_then(|id| sql::get_source_from_id(id).ok())
        .and_then(|source| source.stream_user_agent);
    let url = channel.url.context("no channel url")?;
    let ignore_ssl = headers.as_ref().is_some_and(|h| h.ignore_ssl == Some(true));
    let mut args = header_args(headers, stream_user_agent);
    args.extend(hls_args(url.clone(), playlist));
    Ok(with_certificates_ignored(args, ignore_ssl, &url))
}

/// ffmpeg refuses to start when it is told to ignore certificates and never meets one, so for
/// a plain http address that comes second: the address may still redirect to an https one.
fn with_certificates_ignored(args: Vec<String>, ignore_ssl: bool, url: &str) -> Vec<Vec<String>> {
    if !ignore_ssl || !is_http(url) {
        return vec![args];
    }
    let ignoring = [
        ["-tls_verify", "0"].map(String::from).to_vec(),
        args.clone(),
    ]
    .concat();
    if has_scheme(url, "https") {
        vec![ignoring]
    } else {
        vec![args, ignoring]
    }
}

/// Copies the stream to an HLS playlist. After a drop, the next ffmpeg adds to the playlist it
/// finds, and the playlist never says it ended, so whoever is watching keeps watching.
fn hls_args(url: String, playlist: &Path) -> Vec<String> {
    let mut args = vec!["-nostdin".to_string()];
    if is_http(&url) {
        args.extend(["-rw_timeout", STALL_TIMEOUT].map(String::from));
    }
    args.extend(["-i".to_string(), url]);
    args.extend(["-c", "copy", "-f", "hls", "-hls_time", "5"].map(String::from));
    args.extend(["-hls_list_size", "6", "-hls_flags"].map(String::from));
    args.push("delete_segments+append_list+omit_endlist".to_string());
    args.push(playlist.to_string_lossy().to_string());
    args
}

/// Whether `url` has this scheme (`http` or `https`), in any case.
fn has_scheme(url: &str, scheme: &str) -> bool {
    url.split_once("://")
        .is_some_and(|(found, _)| found.trim().eq_ignore_ascii_case(scheme))
}

fn is_http(url: &str) -> bool {
    has_scheme(url, "http") || has_scheme(url, "https")
}

/// Runs ffmpeg until `stop` is cancelled, opening the channel again whenever it drops. Fails
/// if the channel can't be opened, or not any more. Goes to the next of `variants`, ffmpeg's
/// options, when one gives no video.
async fn keep_ffmpeg_running(
    variants: &[Vec<String>],
    playlist: &Path,
    stop: &CancellationToken,
) -> Result<()> {
    let ffmpeg_path = get_bin(FFMPEG_BIN_NAME);
    // Attempts in a row that were short, and that gave no video at all.
    let (mut short, mut failed) = (0, 0);
    let mut variant = 0;
    loop {
        let before = modified(playlist);
        let started = Instant::now();
        let mut command = Command::new(&ffmpeg_path);
        #[cfg(target_os = "windows")]
        command.creation_flags(CREATE_NO_WINDOW);
        let mut child = command
            .args(&variants[variant])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .with_context(|| bin_start_error(FFMPEG_BIN_NAME, &ffmpeg_path))?;
        tokio::select! {
            status = child.wait() => { status?; }
            _ = stop.cancelled() => {
                _ = child.kill().await;
                return Ok(());
            }
        }
        let after = modified(playlist);
        if after == before {
            failed += 1;
            variant = (variant + 1) % variants.len();
            if after.is_none() {
                if failed >= variants.len() {
                    bail!("The channel could not be opened");
                }
                continue;
            }
            if failed >= MAX_FAILURES {
                bail!("The channel dropped and could not be opened again");
            }
        } else {
            failed = 0;
        }
        let steady = failed == 0 && started.elapsed() >= STEADY;
        short = if steady { 0 } else { short + 1 };
        tokio::select! {
            _ = tokio::time::sleep(retry_delay(short)) => {}
            _ = stop.cancelled() => return Ok(()),
        }
    }
}

/// Changes each time ffmpeg adds video to the playlist. None before the first time.
fn modified(playlist: &Path) -> Option<SystemTime> {
    std::fs::metadata(playlist).and_then(|m| m.modified()).ok()
}

/// How long to wait before opening the channel again: longer each time it drops soon, so the
/// provider doesn't see a flood of connections.
fn retry_delay(short_attempts: u32) -> Duration {
    Duration::from_secs((1 << short_attempts.min(4)).min(15))
}

/// ffmpeg's input options for the channel's HTTP headers. ffmpeg keeps only the last
/// `-headers` it is given, so Origin and Referer go in one value, each line ending in CRLF.
/// The user agent has its own option and falls back to the source's stream user agent, as
/// it does when mpv plays the channel.
fn header_args(
    headers: Option<ChannelHttpHeaders>,
    stream_user_agent: Option<String>,
) -> Vec<String> {
    let headers = headers.unwrap_or_default();
    let mut args = Vec::new();
    let mut lines = String::new();
    if let Some(origin) = header_value(headers.http_origin) {
        lines.push_str(&format!("Origin: {origin}\r\n"));
    }
    if let Some(referrer) = header_value(headers.referrer) {
        lines.push_str(&format!("Referer: {referrer}\r\n"));
    }
    if !lines.is_empty() {
        args.push("-headers".to_string());
        args.push(lines);
    }
    if let Some(user_agent) =
        header_value(headers.user_agent).or_else(|| header_value(stream_user_agent))
    {
        args.push("-user_agent".to_string());
        args.push(user_agent);
    }
    args
}

/// Serves the folder on the local network until `stop` is cancelled.
fn start_web_server(
    restream_dir: PathBuf,
    port: u16,
    stop: CancellationToken,
) -> Result<JoinHandle<()>> {
    let in_use = || {
        format!(
            "Port {port} can't be used for re-streaming, another program may be using it. \
             You can choose another port in Settings"
        )
    };
    // Windows lets this bind to a port that another program uses on 127.0.0.1 only, and
    // Watch would reach that program.
    drop(std::net::TcpListener::bind(("127.0.0.1", port)).with_context(in_use)?);
    let (_, server) = warp::serve(warp::fs::dir(restream_dir))
        .try_bind_with_graceful_shutdown(([0, 0, 0, 0], port), stop.cancelled_owned())
        .map_err(|e| anyhow!(e))
        .with_context(in_use)?;
    Ok(tokio::spawn(server))
}

pub async fn start_restream(port: u16, app: AppHandle, channel: Channel) -> Result<()> {
    let running = RunningGuard::new().await;
    let stop = running.0.stop.clone();
    let restream_dir = get_restream_folder()?;
    delete_old_segments(&restream_dir).await?;
    let playlist = restream_dir.join("stream.m3u8");
    let variants = ffmpeg_args(channel, &playlist)?;
    let mut web_server = start_web_server(restream_dir, port, stop.clone())?;
    let announce = async {
        while !playlist.exists() {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let _ = app.emit("restream_started", true);
        std::future::pending::<()>().await;
    };
    let result = tokio::select! {
        result = keep_ffmpeg_running(&variants, &playlist, &stop) => result,
        _ = announce => Ok(()),
    };
    stop.cancel();
    // A viewer in the middle of a download doesn't hold this up.
    if tokio::time::timeout(Duration::from_secs(1), &mut web_server)
        .await
        .is_err()
    {
        web_server.abort();
        _ = web_server.await;
    }
    result
}

pub fn stop_restream() {
    if let Some(running) = RUNNING.lock().unwrap().as_ref() {
        running.stop.cancel();
    }
}

/// Stops the re-stream and waits for ffmpeg to end, which would otherwise keep running, and
/// keep a connection to the provider, after LubaTV has closed.
pub fn close() {
    let Some(running) = RUNNING.lock().unwrap().clone() else {
        return;
    };
    running.stop.cancel();
    tauri::async_runtime::block_on(async {
        _ = tokio::time::timeout(Duration::from_secs(3), running.finished.cancelled()).await;
    });
}

fn get_restream_folder() -> Result<PathBuf> {
    let mut path = crate::utils::project_dirs()?.cache_dir().to_owned();
    path.push("restream");
    if !path.exists() {
        std::fs::create_dir_all(&path).context("Couldn't create the re-stream folder")?;
    }
    Ok(path)
}

async fn delete_old_segments(dir: &Path) -> Result<()> {
    fs::remove_dir_all(dir).await?;
    fs::create_dir_all(dir).await?;
    Ok(())
}

pub async fn watch_self(port: u16, state: State<'_, Mutex<AppState>>) -> Result<()> {
    let channel = Channel {
        url: Some(format!("http://127.0.0.1:{port}/stream.m3u8").to_string()),
        name: "Local livestream".to_string(),
        favorite: false,
        group: None,
        group_id: None,
        id: Some(-1),
        image: None,
        media_type: crate::media_type::LIVESTREAM,
        series_id: None,
        source_id: None,
        stream_id: None,
        tv_archive: None,
        season_id: None,
        episode_num: None,
        hidden: Some(false),
    };
    mpv::play(channel, false, None, state).await
}

pub fn share_restream(address: String, channel: Channel, path: String) -> Result<()> {
    let channel = CustomChannel {
        headers: sql::get_channel_headers_by_id(channel.id.context("No id on channel?")?)?,
        data: Channel {
            id: Some(-1),
            name: format!("RST | {}", channel.name).to_string(),
            url: Some(address),
            group: None,
            image: channel.image,
            media_type: crate::media_type::LIVESTREAM,
            source_id: None,
            series_id: None,
            group_id: None,
            favorite: false,
            stream_id: None,
            tv_archive: None,
            season_id: None,
            episode_num: None,
            hidden: Some(false),
        },
    };
    serialize_to_file(channel, path)
}

pub async fn get_network_info() -> Result<NetworkInfo> {
    let port = get_settings()?.restream_port.unwrap_or(3000);
    Ok(NetworkInfo {
        port,
        local_ips: get_ips(port)?,
        wan_ip: get_wan_ip(port).await?,
    })
}

fn get_ips(port: u16) -> Result<Vec<String>> {
    Ok(if_addrs::get_if_addrs()?
        .iter()
        .filter(|i| i.ip().is_ipv4() && !i.ip().is_loopback())
        .map(|i| format!("http://{}:{port}/stream.m3u8", i.ip()))
        .collect())
}

async fn get_wan_ip(port: u16) -> Result<String> {
    Ok(format!(
        "http://{}:{port}/stream.m3u8",
        reqwest::get(WAN_IP_API).await?.text().await?
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn ignores_certificates_only_where_there_can_be_any() {
        let args = || vec!["-i".to_string()];
        let ignoring = || ["-tls_verify", "0", "-i"].map(String::from).to_vec();
        let http = "http://host.example/1.ts";
        let https = "HTTPS://host.example/1.ts";
        assert_eq!(with_certificates_ignored(args(), false, https), [args()]);
        assert_eq!(with_certificates_ignored(args(), true, https), [ignoring()]);
        assert_eq!(
            with_certificates_ignored(args(), true, http),
            [args(), ignoring()]
        );
        let other = "rtsp://host.example/1";
        assert_eq!(with_certificates_ignored(args(), true, other), [args()]);
    }

    #[test]
    fn closing_waits_for_the_restream_and_a_new_one_replaces_it() {
        let run = || async {
            let guard = RunningGuard::new().await;
            guard.0.stop.cancelled().await;
            // As long as ffmpeg takes to end.
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let current = || RUNNING.lock().unwrap().clone();
        let wait_for_start = || {
            while current().is_none() {
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        let first = runtime.spawn(run());
        wait_for_start();
        let first_running = current().unwrap();
        let second = runtime.spawn(run());
        runtime.block_on(first).unwrap();
        assert!(first_running.finished.is_cancelled());
        wait_for_start();

        let started = Instant::now();
        close();
        assert!(current().is_none());
        assert!(started.elapsed() < Duration::from_secs(2));
        runtime.block_on(second).unwrap();
        // Nothing to wait for.
        close();
    }

    #[test]
    fn waits_longer_each_time_a_channel_drops_soon() {
        let seconds: Vec<u64> = (0..7).map(|n| retry_delay(n).as_secs()).collect();
        assert_eq!(seconds, [1, 2, 4, 8, 15, 15, 15]);
        assert_eq!(retry_delay(u32::MAX).as_secs(), 15);
    }

    #[tokio::test]
    async fn a_port_in_use_is_an_error() {
        for address in ["0.0.0.0:0", "127.0.0.1:0"] {
            let taken = std::net::TcpListener::bind(address).unwrap();
            let port = taken.local_addr().unwrap().port();
            let error = start_web_server(std::env::temp_dir(), port, CancellationToken::new())
                .unwrap_err()
                .to_string();
            assert!(error.contains(&port.to_string()), "{error}");
        }
    }

    /// Serves a clip and drops the connection after it, `times` times, then refuses.
    fn dropping_server(clip: Vec<u8>, times: usize) -> (String, Arc<AtomicUsize>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/1.ts", listener.local_addr().unwrap());
        let count = Arc::new(AtomicUsize::new(0));
        let requests = count.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                _ = stream.read(&mut [0; 4096]);
                let answer: &[u8] = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";
                if requests.fetch_add(1, Ordering::Relaxed) < times {
                    _ = stream.write_all(&[answer, &clip].concat());
                } else {
                    _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
                }
            }
        });
        (url, count)
    }

    #[tokio::test]
    #[ignore = "needs ffmpeg"]
    async fn a_dropped_channel_is_opened_again() {
        let folder = std::env::temp_dir().join(format!("lubatv-restream-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let clip = folder.join("clip.ts");
        let made = std::process::Command::new(get_bin(FFMPEG_BIN_NAME))
            .args([
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=2",
            ])
            .arg(&clip)
            .status()
            .unwrap();
        assert!(made.success());
        let playlist = folder.join("stream.m3u8");
        let stop = CancellationToken::new();

        // A channel that never opens fails at once.
        let (url, requests) = dropping_server(Vec::new(), 0);
        let error = keep_ffmpeg_running(&[hls_args(url, &playlist)], &playlist, &stop).await;
        assert!(error.is_err());
        assert_eq!(requests.load(Ordering::Relaxed), 1);

        // One that drops goes on in the same playlist, without a flood of connections.
        let (url, requests) = dropping_server(std::fs::read(&clip).unwrap(), 2);
        let args = with_certificates_ignored(hls_args(url.clone(), &playlist), true, &url);
        let run = keep_ffmpeg_running(&args, &playlist, &stop);
        let watch = async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            stop.cancel();
        };
        let (result, _) = tokio::join!(run, watch);
        result.unwrap();
        let text = std::fs::read_to_string(&playlist).unwrap();
        assert!(
            text.contains("stream0.ts") && text.contains("stream1.ts"),
            "{text}"
        );
        assert!(!text.contains("#EXT-X-ENDLIST"), "{text}");
        assert_eq!(requests.load(Ordering::Relaxed), 2);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn sends_every_header_in_one_value() {
        let headers = ChannelHttpHeaders {
            http_origin: Some("http://origin.example".to_string()),
            referrer: Some("http://referrer.example/page".to_string()),
            user_agent: Some("Channel Agent".to_string()),
            ..Default::default()
        };
        assert_eq!(
            header_args(Some(headers), Some("Source Agent".to_string())),
            [
                "-headers",
                "Origin: http://origin.example\r\nReferer: http://referrer.example/page\r\n",
                "-user_agent",
                "Channel Agent",
            ]
        );
    }

    #[test]
    fn uses_the_source_user_agent_when_the_channel_has_none() {
        assert_eq!(
            header_args(None, Some("Source Agent".to_string())),
            ["-user_agent", "Source Agent"]
        );
        assert!(header_args(None, None).is_empty());
    }

    #[test]
    fn drops_headers_with_line_breaks() {
        let headers = ChannelHttpHeaders {
            referrer: Some("http://a.example\r\nX-Injected: 1".to_string()),
            user_agent: Some("Agent\nX-Injected: 1".to_string()),
            ..Default::default()
        };
        assert!(header_args(Some(headers.clone()), None).is_empty());
        assert_eq!(
            header_args(Some(headers), Some("Source Agent".to_string())),
            ["-user_agent", "Source Agent"]
        );
    }
}
