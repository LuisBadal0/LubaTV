//! Keeps a source's library when a refresh brings back too little of it.
//!
//! A refresh replaces everything a source had. A provider that is having trouble can answer
//! with an empty list, a web page, or movies but no live TV; saving that would delete the
//! rest, with its favorites and history. Such a refresh is held back until the user decides.

use std::{collections::HashMap, fmt};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::media_type;

/// How a source's channels are saved.
#[derive(Clone, Debug, PartialEq)]
pub enum Import {
    /// The source is new.
    Add,
    /// Replace what the source had, unless too much of it would go.
    Refresh,
    /// Replace what the source had: the user accepted this loss. The provider is asked again,
    /// so its new answer may be worse; then it is held back again.
    RefreshAnyway(Loss),
}

impl Import {
    pub fn replaces(&self) -> bool {
        *self != Import::Add
    }
}

/// What a refresh would leave of a source.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Loss {
    /// The media types that would be gone altogether.
    pub missing: Vec<u8>,
    /// How many items would be left.
    pub left: usize,
}

/// Items of each media type. Episodes aren't counted: they load when a series is opened.
pub type Counts = HashMap<u8, usize>;

/// A refresh that was not saved, with the reason to show. The user can accept the loss.
#[derive(Debug, Clone, Serialize)]
pub struct HeldBack {
    pub reason: String,
    pub loss: Loss,
}

impl fmt::Display for HeldBack {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} Your library was kept as it was. To use the new list anyway, refresh this source \
             on its own in Settings.",
            self.reason
        )
    }
}

impl std::error::Error for HeldBack {}

const SECTIONS: [(u8, &str); 3] = [
    (media_type::LIVESTREAM, "live TV"),
    (media_type::MOVIE, "movies"),
    (media_type::SERIE, "series"),
];

/// Refuses an empty list, and holds back a refresh that would lose more than three quarters
/// of the source or, with `sections`, all of its live TV, movies or series. `failures` says
/// why a section couldn't be loaded.
pub fn check(
    before: &Counts,
    after: &Counts,
    sections: bool,
    failures: &[(u8, String)],
    import: &Import,
) -> Result<()> {
    let total: usize = before.values().sum();
    let left: usize = after.values().sum();
    if left == 0 {
        bail!("There are no channels in it, so nothing was changed.");
    }
    let accepted = match import {
        Import::Add => return Ok(()),
        Import::Refresh => None,
        Import::RefreshAnyway(loss) => Some(loss),
    };

    let missing: Vec<(u8, &str)> = SECTIONS
        .into_iter()
        .filter(|(kind, _)| sections && before.contains_key(kind) && !after.contains_key(kind))
        .collect();
    let more_missing = missing
        .iter()
        .any(|(kind, _)| accepted.is_none_or(|loss| !loss.missing.contains(kind)));
    // The list may have shrunk a little since the user accepted it, but not by a quarter.
    let too_few = left * 4 < total && accepted.is_none_or(|loss| left * 4 < loss.left * 3);
    if !more_missing && !too_few {
        return Ok(());
    }

    let mut reasons = Vec::new();
    if !missing.is_empty() {
        let names: Vec<&str> = missing.iter().map(|(_, name)| *name).collect();
        reasons.push(format!("There are no {} in it.", names.join(" or ")));
        for (_, failure) in failures
            .iter()
            .filter(|(kind, _)| missing.iter().any(|(missing, _)| missing == kind))
        {
            reasons.push(format!("{}.", failure.trim_end_matches('.')));
        }
    }
    if too_few {
        reasons.push(format!(
            "It has only {left} of the {total} channels, movies and series you have."
        ));
    }
    bail!(HeldBack {
        reason: format!("The new list is incomplete. {}", reasons.join(" ")),
        loss: Loss {
            missing: missing.iter().map(|(kind, _)| *kind).collect(),
            left,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_type::{LIVESTREAM, MOVIE, SERIE};

    fn held_back(result: Result<()>) -> Option<HeldBack> {
        result.err()?.downcast_ref::<HeldBack>().cloned()
    }

    #[test]
    fn holds_back_a_large_drop_only() {
        let full = Counts::from([(LIVESTREAM, 50), (MOVIE, 50)]);
        let quarter = Counts::from([(LIVESTREAM, 25)]);
        let less = Counts::from([(LIVESTREAM, 24)]);
        assert!(check(&full, &quarter, false, &[], &Import::Refresh).is_ok());
        let held = held_back(check(&full, &less, false, &[], &Import::Refresh)).unwrap();
        assert_eq!(
            held.reason,
            "The new list is incomplete. It has only 24 of the 100 channels, movies and series you have."
        );
        assert!(
            check(
                &full,
                &less,
                false,
                &[],
                &Import::RefreshAnyway(held.loss.clone())
            )
            .is_ok()
        );
        assert!(check(&Counts::new(), &less, true, &[], &Import::Add).is_ok());

        // Accepting 24 doesn't accept 2.
        let worse = Counts::from([(LIVESTREAM, 2)]);
        let accepted = Import::RefreshAnyway(held.loss);
        assert!(held_back(check(&full, &worse, false, &[], &accepted)).is_some());
    }

    #[test]
    fn an_empty_list_is_never_saved() {
        let full = Counts::from([(LIVESTREAM, 1)]);
        for import in [
            Import::Add,
            Import::Refresh,
            Import::RefreshAnyway(Loss::default()),
        ] {
            let result = check(&full, &Counts::new(), true, &[], &import);
            assert!(result.is_err(), "{import:?}");
            // There is nothing to go ahead with, so no choice is offered.
            assert!(held_back(result).is_none(), "{import:?}");
        }
    }

    #[test]
    fn holds_back_a_missing_section_and_says_why() {
        let full = Counts::from([(LIVESTREAM, 50), (MOVIE, 50)]);
        let live = Counts::from([(LIVESTREAM, 50)]);
        // Series failed too, but this source has none.
        let failures = [
            (MOVIE, "Failed to load movies: HTTP 503.".to_string()),
            (SERIE, "Failed to load series: HTTP 503".to_string()),
        ];
        let held = held_back(check(&full, &live, true, &failures, &Import::Refresh)).unwrap();
        assert_eq!(
            held.reason,
            "The new list is incomplete. There are no movies in it. Failed to load movies: HTTP 503."
        );
        let accepted = Import::RefreshAnyway(held.loss);
        assert!(check(&full, &live, true, &failures, &accepted).is_ok());
        // Accepting a list without movies doesn't accept one without live TV.
        let movies = Counts::from([(MOVIE, 50)]);
        assert!(held_back(check(&full, &movies, true, &[], &accepted)).is_some());
        // A section the source never had isn't missing.
        assert!(check(&live, &full, true, &[], &Import::Refresh).is_ok());
    }
}
