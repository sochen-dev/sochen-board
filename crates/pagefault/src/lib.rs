//! pagefault: local compaction for coding-agent sessions.
//!
//! The context window is a cache and the repo's memory graph is the backing
//! store. When an agent's history is compacted, pagefault keeps the steps the
//! next ones most likely need, pages the rest out, and learns from every page
//! fault (something the agent had to fetch again) what to keep next time.

pub mod adapter;
pub mod extract;
pub mod graph;
pub mod learn;
pub mod model;
pub mod policy;
pub mod service;
pub mod sim;
pub mod sqlite;
