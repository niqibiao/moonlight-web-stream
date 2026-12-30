use crate::{app::AppError, cli::ConfigCommand, config::Config, crypto::install_crypto_provider};
use moonlight_common::crypto::rustcrypto;
use rustls::{
    ServerConfig,
    crypto::CryptoProvider,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};
use std::{
    fs::OpenOptions,
    io::{self, IsTerminal},
    path::PathBuf,
    str::FromStr,
};
use tokio::fs::{self};
use tracing::{Level, Span, level_filters::LevelFilter, span};
use tracing_actix_web::{RootSpanBuilder, TracingLogger};
use tracing_appender::non_blocking;
use tracing_subscriber::{
    EnvFilter, Registry,
    fmt::{self},
    layer::SubscriberExt,
    util::SubscriberInitExt,
};
use venator::Venator;

use actix_web::{
    App as ActixApp, HttpServer,
    body::MessageBody,
    dev::{ServiceRequest, ServiceResponse},
    http::{
        StatusCode,
        header::{self, HeaderMap, HeaderValue},
    },
    middleware::{self, Next},
    web::{Data, scope},
};
use tracing::{error, info, trace};

use crate::{
    api::api_service,
    app::App,
    cli::{Cli, Command},
    human_json::preprocess_human_json,
    web::{web_config_js_service, web_service},
};

mod api;
mod app;
mod web;

mod cli;
mod config;
mod crypto;
mod human_json;

#[actix_web::main]
async fn main() {
    let cli = Cli::load();

    // Load Config
    let config_path = PathBuf::from_str(&cli.config_path).expect("invalid config file path");
    let mut config = match fs::read_to_string(&config_path).await {
        Ok(mut value) => {
            value = preprocess_human_json(value);

            serde_json::from_str(&value).expect("invalid file")
        }
        Err(err) if matches!(err.kind(), io::ErrorKind::NotFound) => Config::default(),
        Err(err) => {
            panic!("failed to read config: {err}");
        }
    };
    cli.options.apply(&mut config);

    match cli.command {
        Some(Command::Config(ConfigCommand::Print)) => {
            let json =
                serde_json::to_string_pretty(&config).expect("failed to serialize config to json");
            println!("{json}");
            return;
        }
        Some(Command::Config(ConfigCommand::Generate)) => {
            let value_str =
                serde_json::to_string_pretty(&config).expect("failed to serialize file");

            if let Some(parent) = config_path.parent() {
                fs::create_dir_all(parent)
                    .await
                    .expect("failed to create directories to file");
            }
            fs::write(&config_path, value_str)
                .await
                .expect("failed to write default file");

            println!("Successfully generate config at {config_path:?}");
            return;
        }
        None | Some(Command::Run) => {
            // Fallthrough
        }
    }

    let guard = init_log(&config);

    // Initialize crypto provider
    install_crypto_provider();

    // Start the server
    if let Err(err) = start(config).await {
        error!("{err:?}");
    }

    drop(guard);
}

fn init_log(config: &Config) -> Option<non_blocking::WorkerGuard> {
    let config_level_filter = match config.log.level_filter {
        log::LevelFilter::Off => LevelFilter::OFF,
        log::LevelFilter::Error => LevelFilter::ERROR,
        log::LevelFilter::Info => LevelFilter::INFO,
        log::LevelFilter::Warn => LevelFilter::WARN,
        log::LevelFilter::Debug => LevelFilter::DEBUG,
        log::LevelFilter::Trace => LevelFilter::TRACE,
    };

    let env_filter = EnvFilter::builder()
        .with_default_directive(config_level_filter.into())
        .from_env_lossy()
        // Add default directives
        .add_directive(
            "actix_http::h1=debug"
                .parse()
                .expect("failed to add actix-web tracing directive"),
        )
        .add_directive(
            "h2=debug"
                .parse()
                .expect("failed to add h2 tracing directive"),
        )
        .add_directive(
            "mio::poll=debug"
                .parse()
                .expect("failed to add mio tracing directive"),
        )
        // Filter out webrtc specific modules, because they just debug log everything
        .add_directive(
            "rtc::peer_connection::handler::sctp=info"
                .parse()
                .expect("failed to add rtc tracing directive"),
        )
        .add_directive(
            "rtc::peer_connection::handler=info"
                .parse()
                .expect("failed to add rtc tracing directive"),
        )
        .add_directive(
            "rtc_sctp::association=info"
                .parse()
                .expect("failed to add rtc tracing directive"),
        );

    #[cfg(windows)]
    enable_ansi_windows();

    let stdout_layer = fmt::layer().with_ansi(io::stdout().is_terminal());

    let (file_layer, guard) = if let Some(log_file) = &config.log.file_path {
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(log_file)
            .expect("failed to open log file");

        let (writer, guard) = non_blocking(file);

        let fmt_layer = fmt::layer().with_writer(writer).with_ansi(false);

        (Some(fmt_layer), Some(guard))
    } else {
        (None, None)
    };

    let venator = config.log.dev_venator.then(Venator::default);

    Registry::default()
        .with(venator)
        .with(env_filter.clone())
        .with(config_level_filter)
        .with(file_layer)
        .with(stdout_layer)
        .init();

    trace!("Using env_filter: {env_filter}");

    guard
}

#[cfg(windows)]
fn enable_ansi_windows() {
    use std::io;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Console::{
        ENABLE_VIRTUAL_TERMINAL_PROCESSING, GetConsoleMode, SetConsoleMode,
    };

    unsafe {
        let handle = io::stdout().as_raw_handle();
        let mut mode = 0;
        if GetConsoleMode(handle as _, &mut mode) != 0 {
            SetConsoleMode(handle as _, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
        }
    }
}

struct ActixDebugSpan;

impl ActixDebugSpan {
    fn sanitize_headers(headers: &HeaderMap) -> Vec<(String, String)> {
        const SENSITIVE: &[&str] = &[
            "authorization",
            "cookie",
            "set-cookie",
            "host",
            "origin",
            "x-forwarded-host",
            "x-forwarded-for",
        ];

        headers
            .iter()
            .map(|(name, value)| {
                let name_str = name.as_str().to_string();

                let value_str = if SENSITIVE.contains(&name_str.to_ascii_lowercase().as_str()) {
                    "<redacted>".to_string()
                } else {
                    value.to_str().unwrap_or("<binary>").to_string()
                };

                (name_str, value_str)
            })
            .collect()
    }
}

impl RootSpanBuilder for ActixDebugSpan {
    fn on_request_start(request: &ServiceRequest) -> Span {
        let span = span!(
            Level::DEBUG,
            "http_request",
            method = %request.method(),
            path = %request.uri().path_and_query().map(|x| x.as_str()).unwrap_or(""),
        );

        span.in_scope(|| {
            trace!(
                headers = ?Self::sanitize_headers(request.headers()),
                peer_addr = ?request.peer_addr(),
                "request details",
            )
        });

        span
    }
    fn on_request_end<B: MessageBody>(
        _span: Span,
        _outcome: &Result<ServiceResponse<B>, actix_web::Error>,
    ) {
    }
}

async fn start(config: Config) -> Result<(), anyhow::Error> {
    let app = App::new(config.clone()).await?;
    let app = Data::new(app);

    let bind_address = app.config().web_server.bind_address;
    let server = HttpServer::new({
        let url_path_prefix = config.web_server.url_path_prefix.clone();
        let app = app.clone();

        move || {
            ActixApp::new()
                .wrap(middleware::Compress::default())
                .wrap(TracingLogger::<ActixDebugSpan>::new())
                .service(
                    scope(&url_path_prefix)
                        .app_data(app.clone())
                        .wrap(middleware::from_fn(cache_control_middleware))
                        .service(api_service())
                        .service(web_config_js_service())
                        .service(web_service()),
                )
        }
    })
    .tcp_nodelay(true);

    if let Some(certificate) = app.config().web_server.certificate.as_ref() {
        info!("[Server]: Running Https Server with ssl tls");

        let certificate_chain = {
            let results =
                CertificateDer::pem_file_iter(&certificate.certificate_pem)?.collect::<Vec<_>>();
            let mut chain = Vec::with_capacity(results.len());

            for result in results {
                chain.push(result?);
            }

            chain
        };
        let private_key = PrivateKeyDer::from_pem_file(&certificate.private_key_pem)?;

        let config = ServerConfig::builder_with_provider(
            CryptoProvider::get_default()
                .expect("no crypto provider installed")
                .clone(),
        )
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certificate_chain, private_key)?;

        server.bind_rustls_0_23(bind_address, config)?.run().await?;
    } else {
        server.bind(bind_address)?.run().await?;
    }

    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CachePolicy {
    Skip,
    NoStore,
    Revalidate,
    Immutable,
}

fn strip_path_prefix<'a>(path: &'a str, prefix: &str) -> &'a str {
    let normalized = prefix.trim_end_matches('/');
    if normalized.is_empty() {
        return path;
    }
    match path.strip_prefix(normalized) {
        Some("") => "/",
        Some(rest) if rest.starts_with('/') => rest,
        _ => path,
    }
}

fn is_content_hashed_asset(rel_path: &str) -> bool {
    let Some(file_name) = rel_path.rsplit('/').next() else {
        return false;
    };
    let Some((stem, ext)) = file_name.rsplit_once('.') else {
        return false;
    };
    let is_cacheable_ext = matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs"
            | "wasm"
            | "css"
            | "svg"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "ico"
            | "woff2"
    );
    if !is_cacheable_ext {
        return false;
    }

    let has_dot_hash = stem
        .rsplit_once('.')
        .is_some_and(|(_, hash)| hash.len() >= 8 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    let is_full_hash = stem.len() >= 16 && stem.bytes().all(|b| b.is_ascii_hexdigit());

    has_dot_hash || is_full_hash
}

fn cache_policy_for_path(rel_path: &str) -> CachePolicy {
    if rel_path == "/api/app/image" {
        CachePolicy::Skip
    } else if rel_path == "/api" || rel_path.starts_with("/api/") || rel_path == "/config.js" {
        CachePolicy::NoStore
    } else if is_content_hashed_asset(rel_path) {
        CachePolicy::Immutable
    } else {
        CachePolicy::Revalidate
    }
}

/// Apply tiered caching headers:
/// - 101 WebSocket upgrades and `/api/app/image` (ETag managed by handler) are untouched.
/// - `/api/*` and `/config.js` are never cached (`no-store`).
/// - Successful content-hashed static bundles are cached immutably for 1 year.
/// - Other static files (HTML, manifest, unhashed assets) use `no-cache` for 304 revalidation.
async fn cache_control_middleware(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, actix_web::Error> {
    let prefix = req
        .app_data::<Data<App>>()
        .map(|app| app.config().web_server.url_path_prefix.clone())
        .unwrap_or_default();
    let rel_path = strip_path_prefix(req.path(), &prefix).to_owned();

    let mut res = next.call(req).await?;
    apply_cache_control(&mut res, &rel_path);
    Ok(res)
}

fn apply_cache_control<B>(res: &mut ServiceResponse<B>, rel_path: &str) {
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        return;
    }

    let policy = match cache_policy_for_path(rel_path) {
        CachePolicy::Skip => return,
        CachePolicy::NoStore => CachePolicy::NoStore,
        other if res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED => other,
        _ => CachePolicy::NoStore,
    };

    match policy {
        CachePolicy::Skip => {}
        CachePolicy::NoStore => {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store, no-cache, must-revalidate, private"),
            );
            res.headers_mut()
                .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
            res.headers_mut()
                .insert(header::EXPIRES, HeaderValue::from_static("0"));
        }
        CachePolicy::Revalidate => {
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        }
        CachePolicy::Immutable => {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
        }
    }
}

fn random_bytes(bytes: &mut [u8]) -> Result<(), AppError> {
    rustcrypto::CRYPTO_PROVIDER
        .random_provider
        .random_bytes(bytes)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_files::Files;
    use actix_web::{HttpResponse, test as actix_test, web};

    #[test]
    fn cache_policy_classifies_paths_with_and_without_prefix() {
        assert_eq!(cache_policy_for_path("/api/user"), CachePolicy::NoStore);
        assert_eq!(cache_policy_for_path("/api/app/image"), CachePolicy::Skip);
        assert_eq!(cache_policy_for_path("/config.js"), CachePolicy::NoStore);
        assert_eq!(
            cache_policy_for_path("/stream.a1b2c3d4e5f6.js"),
            CachePolicy::Immutable
        );
        assert_eq!(
            cache_policy_for_path("/0123456789abcdef0123.wasm"),
            CachePolicy::Immutable
        );
        assert_eq!(
            cache_policy_for_path("/stream.html"),
            CachePolicy::Revalidate
        );
        assert_eq!(cache_policy_for_path("/"), CachePolicy::Revalidate);
        assert_eq!(
            cache_policy_for_path("/manifest.json"),
            CachePolicy::Revalidate
        );

        assert_eq!(
            strip_path_prefix("/moonlight/stream.a1b2c3d4e5f6.js", "/moonlight"),
            "/stream.a1b2c3d4e5f6.js"
        );
        assert_eq!(
            strip_path_prefix("/moonlight/api/user", "/moonlight/"),
            "/api/user"
        );
        assert_eq!(strip_path_prefix("/moonlight", "/moonlight"), "/");
        assert_eq!(strip_path_prefix("/stream.html", ""), "/stream.html");
    }

    #[actix_web::test]
    async fn compression_and_tiered_cache_headers_work_for_static_and_api() {
        let dir =
            std::env::temp_dir().join(format!("moonlight-web-cache-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let wasm_payload = vec![0x61u8; 64 * 1024];
        std::fs::write(dir.join("0123456789abcdef0123.wasm"), &wasm_payload)
            .expect("write wasm fixture");
        std::fs::write(
            dir.join("stream.a1b2c3d4e5f6.js"),
            "console.log('stream');".repeat(200),
        )
        .expect("write js fixture");
        std::fs::write(
            dir.join("stream.html"),
            "<!doctype html><html><body>stream</body></html>",
        )
        .expect("write html fixture");

        let app = actix_test::init_service(
            ActixApp::new()
                .wrap(middleware::Compress::default())
                .wrap(middleware::from_fn(cache_control_middleware))
                .route(
                    "/api/user",
                    web::get().to(|| async { HttpResponse::Ok().body("{}") }),
                )
                .route(
                    "/config.js",
                    web::get().to(|| async { HttpResponse::Ok().body("window.__CONFIG_JS__={}") }),
                )
                .service(
                    Files::new("/", dir.clone())
                        .index_file("index.html")
                        .try_compressed(),
                ),
        )
        .await;

        // Hashed wasm: gzip compressed and immutable cache header.
        let req = actix_test::TestRequest::get()
            .uri("/0123456789abcdef0123.wasm")
            .insert_header((header::ACCEPT_ENCODING, "gzip"))
            .to_request();
        let res = actix_test::call_service(&app, req).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(header::CACHE_CONTROL)
                .expect("cache-control header for wasm"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            res.headers()
                .get(header::CONTENT_ENCODING)
                .expect("content-encoding header for wasm"),
            "gzip"
        );
        let body = actix_test::read_body(res).await;
        assert!(body.len() < wasm_payload.len() / 10);
        assert_eq!(&body[..2], &[0x1f, 0x8b]);

        // Uncompressed request returns exact bytes.
        let req = actix_test::TestRequest::get()
            .uri("/0123456789abcdef0123.wasm")
            .to_request();
        let res = actix_test::call_service(&app, req).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res.headers().get(header::CONTENT_ENCODING).is_none());
        assert_eq!(actix_test::read_body(res).await.as_ref(), &wasm_payload[..]);

        // Hashed js: immutable.
        let req = actix_test::TestRequest::get()
            .uri("/stream.a1b2c3d4e5f6.js")
            .to_request();
        let res = actix_test::call_service(&app, req).await;
        assert_eq!(
            res.headers()
                .get(header::CACHE_CONTROL)
                .expect("cache-control header for hashed js"),
            "public, max-age=31536000, immutable"
        );

        // HTML: no-cache (revalidatable).
        let req = actix_test::TestRequest::get()
            .uri("/stream.html")
            .to_request();
        let res = actix_test::call_service(&app, req).await;
        assert_eq!(
            res.headers()
                .get(header::CACHE_CONTROL)
                .expect("cache-control header for html"),
            "no-cache"
        );

        // config.js & /api/user: no-store.
        for path in ["/config.js", "/api/user"] {
            let req = actix_test::TestRequest::get().uri(path).to_request();
            let res = actix_test::call_service(&app, req).await;
            assert_eq!(
                res.headers()
                    .get(header::CACHE_CONTROL)
                    .expect("cache-control header for no-store path"),
                "no-store, no-cache, must-revalidate, private"
            );
        }

        // 404 for hashed path must not be cached immutably.
        let req = actix_test::TestRequest::get()
            .uri("/deadbeefdeadbeef.js")
            .to_request();
        let res = actix_test::call_service(&app, req).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            res.headers()
                .get(header::CACHE_CONTROL)
                .expect("cache-control header for 404"),
            "no-store, no-cache, must-revalidate, private"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
