//! word-synced lyrics from netease cloud music ("yrc" format), fetched by
//! the backend because the service sends no cors headers.
//!
//! this is netease's unofficial web api: it can change or block at any
//! time, and it is not licensed for third-party apps. only the track's
//! title, artist and duration are sent. the ui falls back to lrclib when
//! this returns nothing. (a setting to turn it off comes in step 5.)

use std::time::Duration;

use serde::Deserialize;

const USER_AGENT: &str = "Quiera/0.1 (+https://github.com/quierapro/quiera-island)";
const SEARCH_URL: &str = "https://music.163.com/api/search/get";
const LYRIC_URL: &str = "https://music.163.com/api/song/lyric/v1";

#[derive(Debug, Clone, Deserialize)]
pub struct Song {
    pub id: u64,
    pub name: String,
    #[serde(default, alias = "ar")]
    pub artists: Vec<Artist>,
    /// length in ms.
    #[serde(default, alias = "dt")]
    pub duration: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Artist {
    pub name: String,
}

#[derive(Deserialize)]
struct SearchResponse {
    result: Option<SearchResult>,
}

#[derive(Deserialize)]
struct SearchResult {
    #[serde(default)]
    songs: Vec<Song>,
}

#[derive(Deserialize)]
struct LyricResponse {
    yrc: Option<LyricBody>,
}

#[derive(Deserialize)]
struct LyricBody {
    lyric: Option<String>,
}

/// lowercase letters and digits only, so "don't stop (remix)" compares
/// equal to "dont stop remix".
fn normalize(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// the search result that is the same recording, or none when nothing is
/// close enough: wrong lyrics are worse than none.
pub fn best_match(
    songs: &[Song],
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
) -> Option<u64> {
    ranked(songs, title, artist, duration_ms, false)
        .first()
        .copied()
}

fn ranked(
    songs: &[Song],
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
    strict: bool,
) -> Vec<u64> {
    let want_title = normalize(title);
    let want_artist = normalize(artist);
    if want_title.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<_> = songs
        .iter()
        .filter_map(|song| {
            let name = normalize(&song.name);
            let title_score = if name == want_title {
                3
            } else if !name.is_empty() && (name.contains(&want_title) || want_title.contains(&name))
            {
                1
            } else {
                return None;
            };
            let artist_score = if want_artist.is_empty() {
                0
            } else if song.artists.iter().any(|a| {
                let a = normalize(&a.name);
                !a.is_empty() && (a.contains(&want_artist) || want_artist.contains(&a))
            }) {
                2
            } else {
                -2
            };
            let duration_score = match duration_ms {
                Some(d) if song.duration > 0 => match song.duration.abs_diff(d) {
                    0..=3000 => 2,
                    3001..=8000 => 1,
                    _ => -3,
                },
                _ => 0,
            };
            let score = title_score + artist_score + duration_score;
            let same = title_score == 3
                && artist_score == 2
                && !duration_ms.is_some_and(|expected| {
                    song.duration > 0 && song.duration.abs_diff(expected) > 4000
                });
            (score >= 3 && (!strict || same)).then_some((score, song.id))
        })
        .collect();
    scored.sort_by_key(|(score, _)| *score);
    scored.into_iter().rev().map(|(_, id)| id).collect()
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(6)))
        .user_agent(USER_AGENT)
        .build()
        .into()
}

fn fetch(
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
    strict: bool,
) -> Result<Option<String>, ureq::Error> {
    let agent = agent();
    let query = format!("{title} {artist}");
    let found: SearchResponse = agent
        .get(SEARCH_URL)
        .query("s", query.trim())
        .query("type", "1")
        .query("limit", "8")
        .call()?
        .body_mut()
        .read_json()?;
    let songs = found.result.map(|r| r.songs).unwrap_or_default();
    let candidates = if strict {
        ranked(&songs, title, artist, duration_ms, true)
    } else {
        best_match(&songs, title, artist, duration_ms)
            .into_iter()
            .collect()
    };
    for id in candidates.into_iter().take(3) {
        let lyric: LyricResponse = agent
            .get(LYRIC_URL)
            .query("id", id.to_string())
            .query("lv", "1")
            .query("yv", "1")
            .call()?
            .body_mut()
            .read_json()?;
        if let Some(text) = lyric
            .yrc
            .and_then(|body| body.lyric)
            .filter(|text| !text.trim().is_empty())
        {
            return Ok(Some(text));
        }
    }
    Ok(None)
}

/// the word-synced lyrics (raw "yrc" text) of a track, or none.
#[tauri::command]
pub async fn lyrics_word_synced(
    title: String,
    artist: String,
    duration_ms: Option<u64>,
) -> Result<Option<String>, String> {
    if !crate::settings::get().media.netease {
        return Ok(None);
    }
    let strict = crate::settings::get().media.songs_v2;
    tauri::async_runtime::spawn_blocking(move || fetch(&title, &artist, duration_ms, strict))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| {
            log::info!("word-synced lyrics unavailable: {e}");
            e.to_string()
        })
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn lyrics_local(source: u32, title: String, artist: String) -> Option<String> {
    let settings = crate::settings::get().media;
    if !settings.lyrics || !settings.songs_v2 {
        return None;
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::platform::local_lyrics(source, &title, &artist)
    })
    .await
    .ok()
    .flatten()
}

#[derive(Deserialize)]
struct BetterLyrics {
    ttml: String,
}

#[tauri::command]
pub async fn lyrics_better(
    title: String,
    artist: String,
    album: String,
    duration_ms: Option<u64>,
) -> Option<String> {
    let settings = crate::settings::get().media;
    if !settings.lyrics || !settings.songs_v2 || title.is_empty() || artist.is_empty() {
        return None;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let client = agent();
        let mut request = client
            .get("https://api.betterlyrics.org/getLyrics")
            .query("s", &title)
            .query("a", &artist)
            .query("al", &album);
        if let Some(duration) = duration_ms {
            request = request.query(
                "d",
                duration
                    .saturating_add(500)
                    .saturating_div(1000)
                    .to_string(),
            );
        }
        if let Ok(key) = std::env::var("QUIERA_BETTER_LYRICS_API_KEY")
            && !key.trim().is_empty()
        {
            request = request.header("X-API-Key", key.trim());
        }
        let response: BetterLyrics = request.call().ok()?.body_mut().read_json().ok()?;
        (response.ttml.len() <= 256 * 1024).then_some(response.ttml)
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(id: u64, name: &str, artist: &str, duration: u64) -> Song {
        Song {
            id,
            name: name.into(),
            artists: vec![Artist {
                name: artist.into(),
            }],
            duration,
        }
    }

    #[test]
    fn picks_the_same_title_artist_and_length() {
        let songs = [
            song(1, "Bad Guy (Remix)", "Someone Else", 200_000),
            song(2, "bad guy", "Billie Eilish", 194_000),
            song(3, "Bad Guy", "Billie Eilish", 260_000),
        ];
        assert_eq!(
            best_match(&songs, "Bad Guy", "Billie Eilish", Some(194_087)),
            Some(2)
        );
    }

    #[test]
    fn rejects_a_different_song() {
        let songs = [song(1, "Good Girl", "Billie Eilish", 194_000)];
        assert_eq!(
            best_match(&songs, "Bad Guy", "Billie Eilish", Some(194_000)),
            None
        );
    }

    #[test]
    fn rejects_the_right_title_by_another_artist_with_another_length() {
        let songs = [song(1, "Flowers", "Someone Else", 300_000)];
        assert_eq!(
            best_match(&songs, "Flowers", "Miley Cyrus", Some(200_000)),
            None
        );
    }

    #[test]
    fn works_without_a_duration() {
        let songs = [song(7, "Tout va bien", "Orelsan", 0)];
        assert_eq!(best_match(&songs, "Tout va bien", "OrelSan", None), Some(7));
    }

    #[test]
    fn ignores_case_and_punctuation() {
        assert_eq!(normalize("Don't Stop (Remix)!"), "dontstopremix");
    }
}
