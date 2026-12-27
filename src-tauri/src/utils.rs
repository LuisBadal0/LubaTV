use crate::types::{AppState, Channel, ChannelPreserve};
use crate::{
    log::log,
    m3u,
    refresh::Import,
    settings::{get_default_record_path, get_settings},
    source_type, sql,
    types::Source,
    xtream,
};
use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, Local, Utc};
use directories::ProjectDirs;
use indexmap::IndexMap;
use regex::Regex;
use reqwest::{
    Client,
    header::{HeaderMap, HeaderValue},
};
use serde::Serialize;
use std::{
    env::consts::OS,
    fs::File,
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use which::which;

const MACOS_POTENTIAL_PATHS: [&str; 3] = [
    "/opt/local/bin",    // MacPorts
    "/opt/homebrew/bin", // Homebrew on AARCH64 Mac
    "/usr/local/bin",    // Homebrew on AMD64 Mac
];

const DEFAULT_USER_AGENT: &str = "LubaTV";

static ILLEGAL_CHARS_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[<>:"/\\|?*\x00-\x1F]"#).unwrap());

/// Refreshes a source. When too much of it would go, the refresh fails with
/// [`HeldBack`](crate::refresh::HeldBack) and changes nothing, unless `import` says to go on.
pub async fn refresh_source(source: Source, import: Import) -> Result<()> {
    let id = source.id;
    match source.source_type {
        source_type::M3U => m3u::read_m3u8(source, import)?,
        source_type::M3U_LINK => m3u::get_m3u8_from_link(source, import).await?,
        source_type::XTREAM => xtream::get_xtream(source, import).await?,
        source_type::CUSTOM => {}
        _ => return Err(anyhow!("invalid source_type")),
    }
    if let Some(id) = id {
        sql::update_source_last_updated(id)?;
    }
    Ok(())
}

pub async fn refresh_all() -> Result<()> {
    let sources = sql::get_sources()?
        .into_iter()
        .map(|source| (source.name.clone(), source))
        .collect();
    refresh_each(sources, |source| refresh_source(source, Import::Refresh)).await
}

/// Refreshes each source in turn. One that fails (a provider that is down, an expired
/// account) doesn't stop the ones after it. The error names every source that failed and
/// gives the first one's reason; the others' reasons go to the log.
async fn refresh_each<T, F, Fut>(sources: Vec<(String, T)>, refresh: F) -> Result<()>
where
    F: Fn(T) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    let mut failed = Vec::new();
    let mut first_error = None;
    for (name, source) in sources {
        if let Err(e) = refresh(source).await {
            let e = e.context(format!("Failed to refresh {name}"));
            log(format!("{e:?}"));
            failed.push(name);
            first_error.get_or_insert(e);
        }
    }
    match first_error {
        None => Ok(()),
        Some(e) => Err(e.context(format!("Couldn't refresh {}", failed.join(", ")))),
    }
}

pub fn get_local_time(timestamp: i64) -> Result<DateTime<Local>> {
    let datetime = DateTime::<Utc>::from_timestamp(timestamp, 0).context("no time")?;
    Ok(DateTime::<Local>::from(datetime))
}

pub async fn download(
    state: State<'_, Mutex<AppState>>,
    app: AppHandle,
    channel: Channel,
    download_id: &str,
    path: Option<String>,
) -> Result<()> {
    let source_id = channel.source_id.context("no source id provided")?;
    let source = sql::get_source_from_id(source_id)
        .with_context(|| format!("failed to fetch source with id {}", source_id))?;

    _ = handle_max_streams(&source, &state)
        .await
        .map_err(|e| log(format!("{:?}", e)));

    let token = CancellationToken::new();
    _ = insert_play_token(source_id, download_id.to_string(), token.clone(), &state)
        .await
        .map_err(|e| log(format!("{:?}", e)));

    let headers = sql::get_channel_headers_by_id(channel.id.context("no channel id?")?)?;
    let mut client = Client::builder();
    let mut headers_map = HeaderMap::new();
    if let Some(headers) = headers.as_ref() {
        if let Some(origin) = headers.http_origin.as_ref() {
            headers_map.insert("Origin", HeaderValue::from_str(origin)?);
        }
        if let Some(referrer) = headers.referrer.as_ref() {
            headers_map.insert("Referer", HeaderValue::from_str(referrer)?);
        }
        if let Some(ignore_ssl) = headers.ignore_ssl
            && ignore_ssl
        {
            client = client.danger_accept_invalid_certs(true);
        }
    }
    let user_agent = headers
        .and_then(|f| f.user_agent)
        .or(source.stream_user_agent)
        .unwrap_or_else(|| DEFAULT_USER_AGENT.to_string());
    let client = client
        .user_agent(user_agent)
        .default_headers(headers_map)
        .build()?;
    let url = channel.url.clone().context("no url provided")?;
    let name = channel.name.clone();
    let mut response = client.get(&url).send().await?;
    let total_size = response.content_length().unwrap_or(0);
    let mut downloaded = 0;
    let path = match path {
        Some(p) => p,
        None => get_download_path(get_filename(name, url)?)?,
    };
    let mut file = tokio::fs::File::create(&path).await?;
    let mut send_threshold: f64 = 0.1;
    if !response.status().is_success() {
        let error = response.status();
        bail!("Failed to download movie: HTTP {error}")
    }

    let result: Result<()> = loop {
        tokio::select! {
          chunk = response.chunk() => {
               match chunk {
                   Ok(Some(chunk)) => {
                       if let Err(e) = file.write(&chunk).await {
                           break Err(e.into());
                       }
                       downloaded += chunk.len() as u64;
                       if total_size > 0 {
                           let progress: f64 = (downloaded as f64 / total_size as f64) * 100.0;
                           let progress = (progress * 10.0).trunc() / 10.0;
                           if progress > send_threshold {
                               let _ = app.emit(&format!("progress-{}", download_id), progress);
                               send_threshold = progress + 0.1_f64;
                           }
                       }
                   }
                   Ok(None) => break Ok(()),
                   Err(e) => break Err(e.into()),
               }
          }
          _ = token.cancelled() => {
               break Err(anyhow!("download aborted"));
          }
        }
    };

    _ = remove_from_play_stop(state, &source_id, download_id)
        .await
        .map_err(|e| log(format!("{:?}", e)));

    if let Err(e) = &result
        && e.to_string() == "download aborted"
    {
        drop(file);
        let _ = tokio::fs::remove_file(path).await;
        bail!("download aborted");
    }
    result
}

pub async fn remove_from_play_stop(
    state: State<'_, Mutex<AppState>>,
    source_id: &i64,
    key: &str,
) -> Result<Option<CancellationToken>> {
    let mut state = state.lock().await;
    let map = state
        .play_stop
        .get_mut(source_id)
        .context("no indexMap for sourceId")?;
    Ok(map.shift_remove(key))
}

pub async fn handle_max_streams(source: &Source, state: &State<'_, Mutex<AppState>>) -> Result<()> {
    if let Some((key, token)) = take_oldest_stream(source, state).await? {
        crate::mpv::close_window(source.id, &key);
        token.cancel();
    }
    crate::mpv::wait_for_closing(source).await;
    Ok(())
}

/// When the source is at its stream limit, removes its oldest stream (a playback or a
/// download) and returns its key and token without stopping it. The caller must cancel
/// the token, after taking over the stream's player window if it wants to.
pub async fn take_oldest_stream(
    source: &Source,
    state: &State<'_, Mutex<AppState>>,
) -> Result<Option<(String, CancellationToken)>> {
    let max_streams = source.max_streams.unwrap_or(1);
    let mut guard = state.lock().await;
    let Some(channels) = guard
        .play_stop
        .get_mut(source.id.as_ref().context("no id")?)
    else {
        return Ok(None);
    };
    if channels.len() < max_streams.into() {
        return Ok(None);
    }
    let oldest = channels
        .shift_remove_index(0)
        .context("failed to remove channel from indexMap")?;
    Ok(Some(oldest))
}

pub async fn insert_play_token(
    source_id: i64,
    key: String,
    token: CancellationToken,
    state: &State<'_, Mutex<AppState>>,
) -> Result<()> {
    let mut guard = state.lock().await;
    guard
        .play_stop
        .entry(source_id)
        .or_insert_with(IndexMap::<String, CancellationToken>::new)
        .insert(key, token);
    Ok(())
}

fn get_filename(channel_name: String, url: String) -> Result<String> {
    let extension = get_extension(url);
    let channel_name = sanitize(channel_name);
    let filename = format!("{channel_name}.{extension}").to_string();
    Ok(filename)
}

/// The extension for a downloaded file, from the last part of the address's path:
/// ".../42.mkv?token=1" gives "mkv". Addresses without one, such as "http://host.com/live"
/// or PHP links, get "mp4".
fn get_extension(url: String) -> String {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    let path = match path.split_once("://") {
        Some((_, rest)) => rest.split_once('/').map_or("", |(_, path)| path),
        None => path,
    };
    path.rsplit('/')
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .map(|(_, extension)| extension)
        .filter(|extension| {
            (1..=5).contains(&extension.len())
                && extension.chars().all(|c| c.is_ascii_alphanumeric())
                && !extension.eq_ignore_ascii_case("php")
        })
        .unwrap_or("mp4")
        .to_string()
}

pub fn sanitize(str: String) -> String {
    ILLEGAL_CHARS_REGEX.replace_all(&str, "").to_string()
}

fn get_download_path(file_name: String) -> Result<String> {
    let settings = get_settings()?;
    let path = match settings.recording_path {
        Some(path) => path,
        None => get_default_record_path()?,
    };
    let mut path = Path::new(&path).to_path_buf();
    path.push(file_name);
    Ok(path.to_string_lossy().to_string())
}
pub fn get_bin(bin: &str) -> String {
    if OS == "linux" || which(bin).is_ok() {
        return bin.to_string();
    } else if OS == "macos" {
        return find_macos_bin(bin);
    }
    // Windows: the player files LubaTV keeps up to date (see player_files).
    crate::player_files::path(&format!("{bin}.exe"))
        .to_string_lossy()
        .to_string()
}

/// Folder with the bundled players. Installers put mpv, ffmpeg and yt-dlp in a `deps`
/// folder next to the executable.
#[cfg(not(debug_assertions))]
pub(crate) fn deps_dir() -> PathBuf {
    let mut path = std::env::current_exe().unwrap();
    path.pop();
    path.push("deps");
    path
}

/// Development builds run from Cargo's target folder, so they use the project's
/// `src-tauri/deps` instead (filled by `scripts/fetch-windows-deps.ps1`).
#[cfg(debug_assertions)]
pub(crate) fn deps_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("deps")
}

/// Error context for a player binary that failed to start.
pub fn bin_start_error(bin: &str, path: &str) -> String {
    let mut message = format!("Could not start {bin} ({path}). Make sure {bin} is installed.");
    if cfg!(debug_assertions) && OS == "windows" {
        message.push_str(" For development builds, run scripts/fetch-windows-deps.ps1.");
    }
    message
}

pub fn find_macos_bin(bin: &str) -> String {
    MACOS_POTENTIAL_PATHS
        .iter()
        .map(|path| {
            let mut path = Path::new(path).to_path_buf();
            path.push(bin);
            path
        })
        .find(|path| path.exists())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| {
            log(format!("Could not find {} on MacOS host", bin));
            bin.to_string()
        })
}

pub fn serialize_to_file<T: Serialize>(obj: T, path: String) -> Result<()> {
    let data = serde_json::to_string(&obj)?;
    std::fs::write(path, data)?;
    Ok(())
}

pub fn backup_favs(source_id: i64, path: String) -> Result<()> {
    sql::do_tx(|tx| {
        let preserve = sql::get_preserve(tx, source_id)?;
        serialize_to_file(preserve, path)?;
        Ok(())
    })?;
    Ok(())
}

pub fn restore_favs(source_id: i64, path: String) -> Result<()> {
    let data = std::fs::read_to_string(path)?;
    let preserve: Vec<ChannelPreserve> = serde_json::from_str(&data)?;
    sql::do_tx(|tx| {
        sql::restore_preserve(tx, source_id, preserve)?;
        Ok(())
    })?;
    Ok(())
}

pub fn is_container() -> bool {
    std::env::var("container").is_ok()
}

pub fn create_nuke_request() -> Result<()> {
    let path = get_nuke_path()?;
    File::create(path)?;
    std::process::exit(0);
}

/// Set to a folder to keep LubaTV's database, cache, logs and player files there instead of
/// in the user's folders, so a development run never touches a real library.
pub const HOME_ENV: &str = "LUBATV_HOME";

/// LubaTV's data, cache and log folders.
pub struct Dirs {
    data: PathBuf,
    data_local: PathBuf,
    cache: PathBuf,
}

impl Dirs {
    fn under(home: &Path) -> Self {
        Self {
            data: home.join("data"),
            data_local: home.join("local"),
            cache: home.join("cache"),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data
    }

    pub fn data_local_dir(&self) -> &Path {
        &self.data_local
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache
    }
}

/// The folder set in `LUBATV_HOME`, if any.
pub fn isolated_home() -> Option<PathBuf> {
    std::env::var_os(HOME_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// LubaTV's data, cache and log folders: the user's, or those under `LUBATV_HOME`.
pub fn project_dirs() -> Result<Dirs> {
    if let Some(home) = isolated_home() {
        return Ok(Dirs::under(&home));
    }
    let dirs = ProjectDirs::from("dev", "luisbadalo", "lubatv").context("project dir not found")?;
    Ok(Dirs {
        data: dirs.data_dir().to_owned(),
        data_local: dirs.data_local_dir().to_owned(),
        cache: dirs.cache_dir().to_owned(),
    })
}

fn get_nuke_path() -> Result<PathBuf> {
    let path = project_dirs()?;
    let path = path.cache_dir();
    let path = path.join("nuke.txt");
    Ok(path)
}

pub fn check_nuke() -> Result<()> {
    let path = get_nuke_path()?;
    if !path.exists() {
        return Ok(());
    }
    std::fs::remove_file(path)?;
    let path = project_dirs()?;
    let data_dir = path.data_dir();
    // Remove the WAL sidecars too, so a stale log is never replayed into the new database
    for name in [
        sql::DB_NAME.to_string(),
        format!("{}-wal", sql::DB_NAME),
        format!("{}-shm", sql::DB_NAME),
    ] {
        let path = data_dir.join(name);
        if path.exists() {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

/// A playlist's header value (Origin, Referer, User-Agent), or `None` when it is empty or holds
/// a line break. A line break would let the playlist add its own headers to the request, or
/// break it.
pub fn header_value(value: Option<String>) -> Option<String> {
    let value = value?;
    if value.trim().is_empty() {
        return None;
    }
    if value.contains(['\r', '\n']) {
        log("Ignored an HTTP header with a line break in it".to_string());
        return None;
    }
    Some(value)
}

pub fn get_user_agent_from_source(source: &Source) -> Result<String> {
    let user_agent: &str = source
        .user_agent
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_USER_AGENT);
    Ok(user_agent.to_string())
}

#[cfg(test)]
mod test_utils {
    use super::{Dirs, get_extension, refresh_each, sanitize};
    use std::sync::Mutex;

    #[tokio::test]
    async fn refresh_all_keeps_going_after_a_failure() {
        let refreshed = Mutex::new(Vec::new());
        let sources = ["First", "Broken", "Last", "Also broken"]
            .map(|name| (name.to_string(), name))
            .to_vec();
        let result = refresh_each(sources, |name| {
            refreshed.lock().unwrap().push(name);
            async move {
                if name.contains("roken") {
                    anyhow::bail!("provider answered HTTP 503");
                }
                Ok(())
            }
        })
        .await;
        assert_eq!(
            *refreshed.lock().unwrap(),
            ["First", "Broken", "Last", "Also broken"]
        );
        let e = format!("{:#}", result.unwrap_err());
        assert_eq!(
            e,
            "Couldn't refresh Broken, Also broken: Failed to refresh Broken: provider answered HTTP 503"
        );
    }

    #[tokio::test]
    async fn refresh_all_succeeds_when_every_source_does() {
        let sources = vec![("Only".to_string(), ())];
        assert!(refresh_each(sources, |_| async { Ok(()) }).await.is_ok());
    }

    #[test]
    fn test_isolated_dirs() {
        // Everything stays under LUBATV_HOME, so a test run can't reach the user's folders.
        let home = std::path::Path::new("lubatv-home");
        let dirs = Dirs::under(home);
        assert_eq!(dirs.data_dir(), home.join("data"));
        assert_eq!(dirs.data_local_dir(), home.join("local"));
        assert_eq!(dirs.cache_dir(), home.join("cache"));
    }

    #[test]
    fn test_dev_deps_dir() {
        // Development builds use src-tauri/deps as it is.
        let expected = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("deps")
            .join("mpv.exe");
        assert_eq!(crate::player_files::path("mpv.exe"), expected);
    }

    #[test]
    fn test_sanitize() {
        assert_eq!(
            "SuperShow Who will win the million".to_string(),
            sanitize("SuperShow: Who will win the million?".to_string())
        );
    }

    fn extension(url: &str) -> String {
        get_extension(url.to_string())
    }

    #[test]
    fn takes_the_extension_from_the_file_name() {
        assert_eq!(extension("http://host:8080/movie/user/pass/42.mkv"), "mkv");
        assert_eq!(extension("http://host/live/user/pass/7.ts"), "ts");
        assert_eq!(extension("https://cdn.example.com/hls/index.m3u8"), "m3u8");
    }

    #[test]
    fn ignores_the_query_and_fragment() {
        assert_eq!(extension("http://host/42.mp4?token=a.b.c"), "mp4");
        assert_eq!(extension("http://host/42.avi#t=10"), "avi");
    }

    #[test]
    fn ignores_dots_in_the_host_and_folders() {
        // Without the host set apart, this one would end in "com".
        assert_eq!(extension("http://provider.example.com"), "mp4");
        assert_eq!(extension("http://host/v1.2/stream"), "mp4");
    }

    #[test]
    fn uses_mp4_for_php_links_and_odd_endings() {
        assert_eq!(extension("http://host/get.php?id=1&type=m3u"), "mp4");
        assert_eq!(extension("http://host/file."), "mp4");
        assert_eq!(extension("http://host/name.with spaces"), "mp4");
    }
}
