//! Harness-agnostic session model. Every harness adapter (see `adapter.rs`)
//! produces these.

use serde::{Deserialize, Serialize};

/// One agent step: what it thought, what it ran or opened, and what it saw.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Step {
    #[serde(default)]
    pub thought: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub observation: String,
}
