#![recursion_limit = "1024"]

#[cfg(feature = "ssr")]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use axum::Router;
    use leptos_axum::{generate_route_list, LeptosRoutes};
    use std::env;

    // Bound, not dropped: this guard flushes whatever the batch processors
    // still hold when `main` returns. `let _ = ` would drop it here and the
    // process would export nothing at all.
    let _otel = webcaldav::telemetry::init();

    webcaldav::init_executor();

    let port = env::var("PORT").unwrap_or_else(|_| "8090".to_string());
    for (key, default) in [
        ("LEPTOS_OUTPUT_NAME", "webcaldav"),
        ("LEPTOS_SITE_ROOT", "."),
        ("LEPTOS_SITE_PKG_DIR", "pkg"),
        ("LEPTOS_SITE_ADDR", &format!("127.0.0.1:{port}")),
        ("LEPTOS_RELOAD_PORT", "3012"),
    ] {
        if env::var(key).is_err() {
            env::set_var(key, default);
        }
    }
    let leptos_options = leptos::config::get_configuration(None)
        .expect("failed to load leptos config")
        .leptos_options;

    let routes = generate_route_list(webcaldav::App);

    let app = Router::new()
        .leptos_routes(&leptos_options, routes, {
            let options = leptos_options.clone();
            move || webcaldav::shell(options.clone())
        })
        .fallback(leptos_axum::file_and_error_handler(webcaldav::shell))
        // Without this the OTLP exporter has log events to send and no spans
        // at all, so the service never appears in Tempo -- which is exactly
        // what happened the first time telemetry was wired up here.
        //
        // `uri().path()`, never the whole URI: /connect carries
        // `?server=...&username=...`, and the username is the CalDAV account
        // name. An access log is the one place it would sit in plain text on
        // disk and in Loki. The portal redacts its query strings for the same
        // reason, where the secret is an OAuth code instead.
        .layer(
            tower_http::trace::TraceLayer::new_for_http()
                .make_span_with(|req: &axum::http::Request<_>| {
                    tracing::info_span!(
                        "http",
                        method = %req.method(),
                        path = %req.uri().path(),
                    )
                })
                .on_request(|_: &axum::http::Request<_>, _: &tracing::Span| {
                    tracing::info!("request");
                })
                .on_response(
                    |res: &axum::http::Response<_>,
                     latency: std::time::Duration,
                     _: &tracing::Span| {
                        tracing::info!(
                            status = res.status().as_u16(),
                            ms = latency.as_millis() as u64,
                            "response"
                        );
                    },
                ),
        )
        .with_state(leptos_options.clone());

    let addr: std::net::SocketAddr = format!("0.0.0.0:{port}").parse()?;
    tracing::info!("webcaldav listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(not(feature = "ssr"))]
pub fn main() {
    // No client-side main function needed; see lib.rs's hydrate() instead.
}
