use std::io::Write;
use std::sync::LazyLock;
use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader},
};

use anyhow::{Context, Result, bail};
use regex::{Captures, Regex};
use rusqlite::Transaction;
use types::{Channel, Source};

use crate::refresh::{self, Import};
use crate::types::ChannelPreserve;
use crate::{
    log, media_type, source_type,
    sql::{self, set_channel_group_id},
    types::{self, ChannelHttpHeaders},
    utils::get_user_agent_from_source,
};

static NAME_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"tvg-name="(?P<name>[^"]*)""#).unwrap());
static NAME_REGEX_ALT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#",(?P<name>[^\n\r\t]*)"#).unwrap());
static ID_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"tvg-id="(?P<id>[^"]*)""#).unwrap());
static LOGO_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"tvg-logo="(?P<logo>[^"]*)""#).unwrap());
static GROUP_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"group-title="(?P<group>[^"]*)""#).unwrap());

static HTTP_ORIGIN_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"http-origin=(?P<origin>.+)"#).unwrap());
static HTTP_REFERRER_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"http-referrer=(?P<referrer>.+)"#).unwrap());
static HTTP_USER_AGENT_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"http-user-agent=(?P<user_agent>.+)"#).unwrap());

struct M3UProcessing {
    channel_line: Option<String>,
    channel_headers: Option<ChannelHttpHeaders>,
    channel_headers_set: bool,
    last_non_empty_line: Option<String>,
    groups: HashMap<String, i64>,
    source_id: i64,
    use_tvg_id: Option<bool>,
    line_count: usize,
}

pub fn read_m3u8(source: Source, import: Import) -> Result<()> {
    let path = match source.source_type {
        source_type::M3U_LINK => get_tmp_path()?,
        _ => source.url.clone().context("no file path found")?,
    };
    let file = File::open(path).context("Failed to open m3u8 file")?;
    let reader = BufReader::new(file);
    let mut sql = sql::get_conn()?;
    let tx = sql.transaction()?;
    save_playlist(&tx, source, reader, import)?;
    tx.commit()?;
    Ok(())
}

/// Saves a playlist's channels. On an error the caller must not commit: the source's old
/// channels may be gone already.
fn save_playlist(
    tx: &Transaction,
    mut source: Source,
    reader: impl BufRead,
    import: Import,
) -> Result<()> {
    let mut channel_preserve: Vec<ChannelPreserve> = Vec::new();
    let mut before = refresh::Counts::new();
    if import.replaces() {
        let id = source.id.context("no source id")?;
        before = sql::count_by_media_type(tx, id)?;
        channel_preserve = sql::get_preserve(tx, id)?;
        sql::wipe(tx, id)?;
    } else {
        source.id = Some(sql::create_or_find_source_by_name(tx, &source)?);
    }
    let mut processing = M3UProcessing {
        channel_headers: None,
        channel_headers_set: false,
        channel_line: None,
        groups: HashMap::new(),
        last_non_empty_line: None,
        source_id: source.id.context("no source id")?,
        use_tvg_id: source.use_tvg_id,
        line_count: 0,
    };
    for (c1, l1) in reader.lines().enumerate() {
        processing.line_count = c1;
        let l1 = match l1.with_context(|| format!("Failed to process line {c1}")) {
            Ok(r) => r,
            Err(e) => {
                log::log(format!("{:?}", e));
                continue;
            }
        };
        let l1_upper = l1.to_uppercase();
        if l1_upper.starts_with("#EXTINF") {
            try_commit_channel(&mut processing, tx);
            processing.channel_line = Some(l1);
            processing.channel_headers_set = false;
        } else if l1_upper.starts_with("#EXTVLCOPT") {
            if processing.channel_headers.is_none() {
                processing.channel_headers = Some(ChannelHttpHeaders {
                    ..Default::default()
                });
            }
            if set_http_headers(
                &l1,
                processing.channel_headers.as_mut().context("no headers")?,
            ) {
                processing.channel_headers_set = true;
            }
        } else if is_address_line(&l1) {
            processing.last_non_empty_line = Some(l1);
        }
    }
    try_commit_channel(&mut processing, tx);
    // Only the total: an address can change between live and movie, so a playlist without one
    // of the two isn't a sign of trouble.
    let after = sql::count_by_media_type(tx, processing.source_id)?;
    refresh::check(&before, &after, false, &[], &import)?;
    if import.replaces() {
        sql::restore_preserve(tx, processing.source_id, channel_preserve)?;
    }
    sql::analyze(tx)?;
    Ok(())
}

/// Whether a line can be a channel's address. Lines starting with `#` are comments or tags
/// (`# === News ===`, `#EXTGRP:…`); taking one as the address would replace the real one
/// above it.
fn is_address_line(line: &str) -> bool {
    let line = line.trim();
    !line.is_empty() && !line.starts_with('#')
}

fn try_commit_channel(processing: &mut M3UProcessing, tx: &Transaction) {
    if let Some(channel) = processing.channel_line.take() {
        if !processing.channel_headers_set {
            processing.channel_headers = None;
        }
        commit_channel(
            channel,
            processing.last_non_empty_line.take(),
            &mut processing.groups,
            processing.channel_headers.take(),
            processing.source_id,
            processing.use_tvg_id,
            tx,
        )
        .with_context(|| {
            format!(
                "Failed to process channel ending at line {}",
                processing.line_count
            )
        })
        .unwrap_or_else(|e| {
            log::log(format!("{:?}", e));
        });
    }
}

fn commit_channel(
    channel_line: String,
    last_line: Option<String>,
    groups: &mut HashMap<String, i64>,
    headers: Option<ChannelHttpHeaders>,
    source_id: i64,
    use_tvg_id: Option<bool>,
    tx: &Transaction,
) -> Result<()> {
    let mut channel = get_channel_from_lines(
        channel_line,
        last_line.context("missing last line")?,
        source_id,
        use_tvg_id,
    )?;
    set_channel_group_id(groups, &mut channel, tx, &source_id).unwrap_or_else(|e| {
        log::log(format!(
            "Failed to set group id for channel: {}, Error: {:?}",
            channel.name, e
        ))
    });
    sql::insert_channel(tx, channel)?;
    if let Some(mut headers) = headers {
        headers.channel_id = Some(tx.last_insert_rowid());
        sql::insert_channel_headers(tx, headers)?;
    }
    Ok(())
}

pub async fn get_m3u8_from_link(source: Source, import: Import) -> Result<()> {
    let user_agent = get_user_agent_from_source(&source)?;
    let client = reqwest::Client::builder().user_agent(user_agent).build()?;
    let url = source.url.clone().context("Invalid source")?;
    let mut response = client.get(&url).send().await?;
    if !response.status().is_success() {
        log::log(format!(
            "Failed to get m3u8 from link, status: {}",
            response.status()
        ));
        bail!(
            "Failed to get m3u8 from link, status: {}",
            response.status()
        );
    }
    let mut file = std::fs::File::create(get_tmp_path()?)?;
    while let Some(chunk) = response.chunk().await? {
        file.write_all(&chunk)?;
    }
    read_m3u8(source, import)
}

fn get_tmp_path() -> Result<String> {
    let mut path = crate::utils::project_dirs()?.cache_dir().to_owned();
    if !path.exists() {
        std::fs::create_dir_all(&path).context("Couldn't create the cache folder")?;
    }
    path.push("get.m3u");
    Ok(path.to_string_lossy().to_string())
}

fn extract_non_empty_capture(caps: Captures) -> Option<String> {
    caps.get(1)
        .map(|m| m.as_str().to_string())
        .filter(|s| !s.trim().is_empty())
}

fn set_http_headers(line: &str, headers: &mut ChannelHttpHeaders) -> bool {
    if let Some(origin) = HTTP_ORIGIN_REGEX
        .captures(line)
        .and_then(extract_non_empty_capture)
    {
        headers.http_origin = Some(origin);
        return true;
    } else if let Some(referrer) = HTTP_REFERRER_REGEX
        .captures(line)
        .and_then(extract_non_empty_capture)
    {
        headers.referrer = Some(referrer);
        return true;
    } else if let Some(user_agent) = HTTP_USER_AGENT_REGEX
        .captures(line)
        .and_then(extract_non_empty_capture)
    {
        headers.user_agent = Some(user_agent);
        return true;
    }
    false
}

fn get_channel_from_lines(
    first: String,
    mut second: String,
    source_id: i64,
    use_tvg_id: Option<bool>,
) -> Result<Channel> {
    second = second.trim().to_string();
    if second.is_empty() {
        bail!("second line is empty");
    }
    let name = NAME_REGEX
        .captures(&first)
        .and_then(extract_non_empty_capture)
        .or_else(|| {
            let id = || {
                ID_REGEX
                    .captures(&first)
                    .and_then(extract_non_empty_capture)
            };
            let name_alt = || {
                NAME_REGEX_ALT
                    .captures(&first)
                    .and_then(extract_non_empty_capture)
            };
            if let Some(true) = use_tvg_id {
                id().or(name_alt())
            } else {
                name_alt().or(id())
            }
        })
        .context("Couldn't find name from Name or ID")?;
    let group = GROUP_REGEX
        .captures(&first)
        .and_then(extract_non_empty_capture);
    let image = LOGO_REGEX
        .captures(&first)
        .and_then(extract_non_empty_capture);
    let channel = Channel {
        id: None,
        name: name.trim().to_string(),
        group: group.map(|x| x.trim().to_string()),
        image: image.map(|x| x.trim().to_string()),
        media_type: get_media_type(&second),
        url: Some(second),
        source_id: Some(source_id),
        series_id: None,
        group_id: None,
        favorite: false,
        stream_id: None,
        tv_archive: None,
        season_id: None,
        episode_num: None,
        hidden: Some(false),
    };
    Ok(channel)
}

/// Extensions only movies come with. Not `webm` or `mpg`, which live channels use too.
const MOVIE_EXTENSIONS: [&str; 6] = ["mp4", "mkv", "avi", "mov", "m4v", "wmv"];

/// Whether an address in a playlist is a movie or a live channel, which playlists don't say.
/// When in doubt it is a live channel, since those are opened again when they drop.
fn get_media_type(url: &str) -> u8 {
    let url = url.trim().to_ascii_lowercase();
    // Some playlists add options for the player after a `|`.
    let address = url.split(['#', '|']).next().unwrap_or_default();
    let (address, query) = address.split_once('?').unwrap_or((address, ""));
    let parts = path_parts(address);
    if let [.., kind, _user, _password, id] = parts[..]
        && is_stream_id(id)
    {
        // Providers with Xtream accounts say it in the address.
        match kind {
            "live" => return media_type::LIVESTREAM,
            "movie" | "series" => return media_type::MOVIE,
            _ => {}
        }
    }
    let is_movie = is_movie_file(&parts)
        // As in `play.php?file=film.mkv`.
        || query
            .split('&')
            .map(|param| param.split_once('=').map_or(param, |(_, value)| value))
            .any(|value| is_movie_file(&path_parts(value)))
        // As in `/vod/123`.
        || matches!(parts[..], [.., "movie" | "movies" | "vod", id]
            if id.bytes().all(|b| b.is_ascii_digit()) && !parts.contains(&"live"));
    if is_movie {
        media_type::MOVIE
    } else {
        media_type::LIVESTREAM
    }
}

/// The folders and file name of an address, without its host, or of a local path.
fn path_parts(address: &str) -> Vec<&str> {
    let path = match address.split_once("://") {
        Some((_, rest)) => rest.split_once('/').map_or("", |(_, path)| path),
        None => address,
    };
    path.split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .collect()
}

fn is_movie_file(parts: &[&str]) -> bool {
    parts
        .last()
        .and_then(|file| file.rsplit_once('.'))
        .is_some_and(|(_, extension)| MOVIE_EXTENSIONS.contains(&extension))
}

/// A number, with or without an extension: how Xtream providers name streams.
fn is_stream_id(file: &str) -> bool {
    let id = file.split_once('.').map_or(file, |(id, _)| id);
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
}

#[cfg(test)]
mod test_m3u {

    use super::save_playlist;
    use crate::m3u::{get_channel_from_lines, get_media_type, is_address_line};
    use crate::media_type;
    use crate::refresh::{HeldBack, Import, Loss};
    use crate::{source_type, sql};

    fn playlist(channels: std::ops::Range<usize>) -> String {
        channels
            .map(|n| format!("#EXTINF:-1,Channel {n}\nhttp://host.example/{n}.ts\n"))
            .collect()
    }

    /// Saves a playlist as the app does: only committed when it succeeds.
    fn save(conn: &mut rusqlite::Connection, playlist: &str, import: Import) -> anyhow::Result<()> {
        let mut source = sql::get_custom_source("Test".to_string());
        source.source_type = source_type::M3U_LINK;
        source.id = import.replaces().then_some(1);
        let tx = conn.transaction()?;
        save_playlist(&tx, source, playlist.as_bytes(), import)?;
        tx.commit()?;
        Ok(())
    }

    fn count(conn: &rusqlite::Connection, filter: &str) -> usize {
        conn.query_row(
            &format!("SELECT COUNT(*) FROM channels WHERE {filter}"),
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn a_bad_refresh_keeps_the_library() {
        let mut conn = sql::test_conn();
        save(&mut conn, &playlist(0..20), Import::Add).unwrap();
        conn.execute(
            "UPDATE channels SET favorite = 1 WHERE name = 'Channel 7'",
            [],
        )
        .unwrap();

        // The provider answers with a web page, then with a stub of the playlist.
        let page = "<!DOCTYPE html><title>Suspended</title>";
        assert!(save(&mut conn, page, Import::Refresh).is_err());
        assert!(save(&mut conn, page, Import::RefreshAnyway(Loss::default())).is_err());
        let error = save(&mut conn, &playlist(0..2), Import::Refresh).unwrap_err();
        let loss = error.downcast_ref::<HeldBack>().unwrap().loss.clone();
        assert_eq!(count(&conn, "1"), 20);
        assert_eq!(count(&conn, "favorite = 1"), 1);

        // A normal refresh goes through and keeps the favorite.
        save(&mut conn, &playlist(5..25), Import::Refresh).unwrap();
        assert_eq!(count(&conn, "1"), 20);
        assert_eq!(count(&conn, "name = 'Channel 7' AND favorite = 1"), 1);

        // So does a small one the user asked for.
        save(&mut conn, &playlist(0..2), Import::RefreshAnyway(loss)).unwrap();
        assert_eq!(count(&conn, "1"), 2);
    }

    #[test]
    fn a_page_without_channels_is_not_added_as_a_source() {
        let mut conn = sql::test_conn();
        assert!(save(&mut conn, "<!DOCTYPE html>", Import::Add).is_err());
        let sources: usize = conn
            .query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))
            .unwrap();
        assert_eq!(sources, 0);
    }

    #[test]
    fn tells_movies_from_live_channels() {
        for movie in [
            "http://host.example/a/film.mp4",
            "http://host.example/a/film.MKV",
            "http://host.example/a/film.avi?token=a.b/c",
            "http://host.example/play.php?file=film.mkv",
            "http://host.example/play.php?film.mkv",
            "http://host.example/play.php?file=films/film.mkv&token=abc",
            "http://host.example/a/film.mkv|User-Agent=Player",
            "http://nas.example/music/live/queen/1986/wembley.mkv",
            "http://host.example/movie/user/pass/5",
            "http://host.example/panel/series/user/pass/5.m3u8",
            "http://host.example/vod/5",
            "C:\\Videos\\film.mkv",
        ] {
            assert_eq!(get_media_type(movie), media_type::MOVIE, "{movie}");
        }
        for live in [
            "http://host.example/1111/1111.ts",
            "http://host.example/user/pass/5",
            "http://host.example/live/user/pass/5.mp4",
            // Channels that show movies all day.
            "https://host.example/movies/index.m3u8",
            "https://movies.example/vod/channel/live.m3u8",
            "https://cdn.example/movie/hls/1080p/index.m3u8",
            "http://host.example/movies/channel.flv",
            "http://host.example/live/movies/7",
            "rtmp://host.example/live/series/stream",
            "http://host.example:8000/live.webm",
            "http://movie/a/b/5",
            "http://station.mov",
            "http://host.example/channel.m3u8?referer=https://station.mov",
            "http://host.example",
            "http://host.example/play.php?file=channel.ts",
            "rtsp://host.example/5",
            "",
        ] {
            assert_eq!(get_media_type(live), media_type::LIVESTREAM, "{live}");
        }
    }

    #[test]
    fn comments_and_tags_are_not_addresses() {
        assert!(is_address_line("http://myurl.local/1234/1234.m3u8"));
        assert!(is_address_line("  http://myurl.local/1234/1234.m3u8  "));
        assert!(!is_address_line("# === BS放送 ==="));
        assert!(!is_address_line("  #EXTGRP:News"));
        assert!(!is_address_line("#"));
        assert!(!is_address_line("   "));
    }

    #[test]
    fn test_get_channel_from_lines() {
        assert!(get_channel_from_lines(r#"#EXTINF:-1 tvg-id="" tvg-name="" tvg-logo="http://myurl.local/logos/amazing/amazing-1.png" group-title="The Best Channels"#.to_string()
       , r#"http://myurl.local/1234/1234/1234"#.to_string(), 0, Some(true)).is_err());
        assert!(get_channel_from_lines(r#"#EXTINF:-1 tvg-id=" " tvg-name="" tvg-logo="http://myurl.local/logos/amazing/amazing-1.png" group-title="The Best Channels"#.to_string()
       , r#"http://myurl.local/1234/1234/1234"#.to_string(), 0, Some(true)).is_err());
        assert!(get_channel_from_lines(r#"#EXTINF:-1 tvg-id="Id Of Channel" tvg-name="Name Of Channel" tvg-logo="http://myurl.local/amazing/stuff.png" group-title="|EU| FRANCE HEVC",Alt Name Of Channel"#.to_string(), "http://myurl.local/1111/1111.ts".to_string(), 0, Some(true)).unwrap().name == "Name Of Channel");
        assert!(get_channel_from_lines(r#"#EXTINF:-1 tvg-id="Id Of Channel" tvg-name="" tvg-logo="http://myurl.local/amazing/stuff.png" group-title="|EU| FRANCE HEVC",Alt Name Of Channel"#.to_string(), "http://myurl.local/1111/1111.ts".to_string(), 0, Some(true)).unwrap().name == "Id Of Channel");
        assert!(get_channel_from_lines(r#"#EXTINF:-1 tvg-id="Id Of Channel" tvg-name="" tvg-logo="http://myurl.local/amazing/stuff.png" group-title="|EU| FRANCE HEVC",Alt Name Of Channel"#.to_string(), "http://myurl.local/1111/1111.ts".to_string(), 0, Some(false)).unwrap().name == "Alt Name Of Channel");
    }
}
