//! Standalone entry point: run the HTTP server on its own (dev + rollback).
//! The desktop app embeds the same code in-process via `spoti_server::serve`.

#[tokio::main]
async fn main() {
    spoti_server::serve().await;
}
