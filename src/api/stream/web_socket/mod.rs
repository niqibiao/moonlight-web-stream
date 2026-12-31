use std::{
    future::poll_fn,
    pin::{Pin, pin},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    task::Poll,
    time::Duration,
};

use crate::api::{
    bindings::{
        HostError, PairStatus, StreamStatsClientboundMessage, StreamStatsServerboundMessage,
        WebSocketChannel, WebSocketClientboundMessage, WebSocketServerboundMessage,
        WebSocketStreamResponse,
    },
    stream::{
        PACKET_SIZE, apply_role_restrictions,
        web_socket::delay_controller::{DelayController, DelayState},
    },
};
use actix_web::{Error, HttpRequest, HttpResponse, get, rt::spawn, web::Payload};
use actix_ws::{Message, MessageStream, ProtocolError};
use bytes::Bytes;
use futures::Stream;
use moonlight_common::{
    proto::stream::{
        audio::stream::AudioStreamEvent, control::stream::ControlStreamEvent,
        video::stream::VideoStreamEvent,
    },
    tokio::{MoonlightStream, MoonlightStreamEvent},
    types::{
        app::AppId,
        audio::AudioConfig,
        connection::{EncryptionFlags, MoonlightStreamSettings, StreamingConfig},
        control::{
            ActiveGamepads,
            packet::{ControlPacket, ControlPacketConfig, PacketDirection},
        },
        error::Error as MoonlightError,
        video::{ColorRange, ColorSpace, ServerFrameType, VideoCapabilities, VideoFormats},
    },
};
use tokio::{
    select,
    sync::mpsc::{
        Receiver, Sender, UnboundedReceiver, UnboundedSender, channel, error::TrySendError,
        unbounded_channel,
    },
    time::{Instant, interval, sleep},
};
use tracing::{Instrument, debug, debug_span, error, info, instrument, trace, warn};

use crate::{
    api::stream::create_control_packet_config,
    app::{AppError, host::HostId, user::AuthenticatedUser},
};

/// Queue delay below which the client has caught up and video is sent again.
const RESUME_DELAY: Duration = Duration::from_millis(100);
/// Minimum time between idr requests while video is dropped.
const IDR_REQUEST_INTERVAL: Duration = Duration::from_millis(250);
/// If the delay is still high after dropping video for this long (with at least one pong received),
/// nothing is queued anymore and the latency of the link itself has changed.
const REBASE_AFTER: Duration = Duration::from_millis(350);
/// After resuming, the idr burst briefly raises the delay, so only severe delay drops video again.
const RESUME_GRACE: Duration = Duration::from_millis(1000);
/// Bounded capacity for queued video frames so stale backlog cannot pile up unboundedly.
const VIDEO_SEND_QUEUE_CAPACITY: usize = 4;
/// Maximum number of queued incoming WebSocket messages drained per loop wakeup.
const MAX_WS_INCOMING_BURST: usize = 32;

mod delay_controller;

enum WsPriorityData {
    Ping(Bytes),
    Bytes(Bytes),
    Text(String),
}

struct WsVideoFrame {
    generation: u64,
    bytes: Bytes,
}

#[derive(Debug, PartialEq, Eq)]
enum WsOutgoing {
    Ping(Bytes),
    Binary(Bytes),
    Text(String),
}

#[derive(Clone)]
struct WsSender {
    priority_tx: UnboundedSender<WsPriorityData>,
    video_tx: Sender<WsVideoFrame>,
    video_generation: Arc<AtomicU64>,
}

impl WsSender {
    fn channel() -> (
        Self,
        UnboundedReceiver<WsPriorityData>,
        Receiver<WsVideoFrame>,
        Arc<AtomicU64>,
    ) {
        let (priority_tx, priority_rx) = unbounded_channel();
        let (video_tx, video_rx) = channel(VIDEO_SEND_QUEUE_CAPACITY);
        let video_generation = Arc::new(AtomicU64::new(0));
        (
            Self {
                priority_tx,
                video_tx,
                video_generation: video_generation.clone(),
            },
            priority_rx,
            video_rx,
            video_generation,
        )
    }

    fn send_priority(&self, data: WsPriorityData) -> bool {
        self.priority_tx.send(data).is_ok()
    }

    fn set_video_generation(&self, generation: u64) {
        self.video_generation.store(generation, Ordering::Release);
    }

    fn try_send_video(
        &self,
        generation: u64,
        bytes: Bytes,
    ) -> Result<(), TrySendError<WsVideoFrame>> {
        self.video_tx.try_send(WsVideoFrame { generation, bytes })
    }
}

async fn run_ws_sender_loop(
    priority_rx: &mut UnboundedReceiver<WsPriorityData>,
    video_rx: &mut Receiver<WsVideoFrame>,
    video_generation: &AtomicU64,
    mut send_fn: impl AsyncFnMut(WsOutgoing) -> bool,
) {
    let mut video_open = true;

    loop {
        let outgoing = select! {
            biased;
            data = priority_rx.recv() => match data {
                Some(WsPriorityData::Ping(bytes)) => WsOutgoing::Ping(bytes),
                Some(WsPriorityData::Bytes(bytes)) => WsOutgoing::Binary(bytes),
                Some(WsPriorityData::Text(text)) => WsOutgoing::Text(text),
                None => break,
            },
            frame = video_rx.recv(), if video_open => match frame {
                Some(frame) => {
                    if frame.generation != video_generation.load(Ordering::Acquire) {
                        continue;
                    }
                    WsOutgoing::Binary(frame.bytes)
                }
                None => {
                    video_open = false;
                    continue;
                }
            },
        };

        if !send_fn(outgoing).await {
            break;
        }
    }
}

#[get("/host/stream/web_socket")]
#[instrument(skip(user, req, body_stream), fields(user = %user.id()))]
pub async fn web_socket_stream(
    mut user: AuthenticatedUser,
    req: HttpRequest,
    body_stream: Payload,
) -> Result<HttpResponse, Error> {
    if !user
        .role()
        .await?
        .permissions()
        .await?
        .allow_transport_websockets
    {
        return Err(AppError::Forbidden.into());
    }

    // upgrade connection to web socket connection
    let (res, mut ws_sender, ws_receiver) = actix_ws::handle(&req, body_stream)?;

    // Create custom prioritized send task: priority queue (ping/control/audio/text)
    // is drained before the bounded, generation-tagged video queue.
    let (mut ws_channel_sender, mut priority_rx, mut video_rx, video_gen_sender) =
        WsSender::channel();
    spawn(
        async move {
            run_ws_sender_loop(
                &mut priority_rx,
                &mut video_rx,
                &video_gen_sender,
                async |msg| match msg {
                    WsOutgoing::Binary(bytes) => ws_sender.binary(bytes).await.is_ok(),
                    WsOutgoing::Text(text) => ws_sender.text(text).await.is_ok(),
                    WsOutgoing::Ping(bytes) => ws_sender.ping(&bytes).await.is_ok(),
                },
            )
            .await;

            debug!("stopped web socket sending task");
        }
        .instrument(debug_span!("ws_sender")),
    );

    spawn(
        async move {
            match handle_ws(user, &mut ws_channel_sender, ws_receiver).await {
                Ok(_) => {}
                Err(err) => {
                    error!(error = %err, "stream failed");

                    if let AppError::Moonlight(MoonlightError::StatusCode { code, reason }) = err
                        && !send_ws_message(
                            &mut ws_channel_sender,
                            WebSocketClientboundMessage::HostError(HostError {
                                code,
                                reason: if reason.is_empty() {
                                    None
                                } else {
                                    Some(reason)
                                },
                            }),
                        )
                    {
                        debug!("failed to send error back to client");
                    }
                }
            }
        }
        .instrument(debug_span!("ws handler")),
    );

    Ok(res)
}

async fn handle_ws(
    mut user: AuthenticatedUser,
    ws_sender: &mut WsSender,
    mut ws_receiver: MessageStream,
) -> Result<(), AppError> {
    let control_config = create_control_packet_config();

    // See if the user is allowed to use web sockets
    let permissions = user.role().await?.permissions().await?;
    if !permissions.allow_transport_websockets {
        return Err(AppError::Forbidden);
    }

    // Wait for stream request
    let stream_request = select! {
        _ = sleep(Duration::from_secs(10)) => {
            return Err(AppError::StreamClosed);
        }
        request = ws_receiver.recv() => request
    };

    // Deserialize message
    let stream_request = match stream_request.expect("stream request") {
        Ok(Message::Text(text)) => text,
        Ok(message) => {
            error!(message = ?message, "web socket received unexpected start message");
            return Err(AppError::StreamClosed);
        }
        Err(err) => {
            error!(error = %err, "web socket protocol error");
            return Err(AppError::StreamClosed);
        }
    };
    let stream_request = match serde_json::from_str::<WebSocketServerboundMessage>(&stream_request)
    {
        Ok(WebSocketServerboundMessage::Request(request)) => request,
        Ok(message) => {
            error!(message = ?message, "expected web socket stream request but got another message");
            return Err(AppError::StreamClosed);
        }
        Err(err) => {
            error!(error = %err, "failed to deserialize json");
            return Err(AppError::StreamClosed);
        }
    };

    // -- Get host
    let host_id = HostId(stream_request.host_id);
    let mut host = user.host(host_id).await?;

    let mut client = host.use_moonlight_client(&mut user).await?;

    let pair_status = host.is_paired(&mut user).await?;
    if !matches!(pair_status, PairStatus::Paired) {
        return Err(AppError::HostNotPaired);
    }

    // -- Get Apps
    let app_id = AppId(stream_request.app_id);
    let apps = client.app_list().await?;
    let app_title = apps
        .into_iter()
        .find(|app| app.id == app_id)
        .map(|app| app.title);

    // -- Start stream
    // get settings
    let mut settings = MoonlightStreamSettings {
        width: stream_request.width,
        height: stream_request.height,
        fps: stream_request.fps,
        fps_x100: stream_request.fps * 100,
        bitrate: stream_request.bitrate,
        packet_size: PACKET_SIZE,
        encryption_flags: EncryptionFlags::AUDIO | EncryptionFlags::FOUNDATION_MICROPHONE,
        streaming_remotely: StreamingConfig::Auto,
        sops: true,
        hdr: stream_request.hdr,
        supported_video_formats: resolve_supported_video_formats(
            stream_request.supported_codecs,
            stream_request.preferred_codecs,
        ),
        // TODO: color range?
        color_space: if stream_request.hdr {
            ColorSpace::Rec2020
        } else {
            ColorSpace::Rec709
        },
        color_range: ColorRange::Limited,
        local_audio_play_mode: stream_request.local_audio_play_mode,
        audio_config: AudioConfig::STEREO,
        gamepads_attached: ActiveGamepads::empty(),
        gamepads_persist_after_disconnect: false,
        // TODO: mic?
        enable_mic: false,
    };

    // apply permissions
    apply_role_restrictions(&permissions, &mut settings);
    settings.supported_video_formats =
        filter_video_formats_for_hdr(settings.supported_video_formats, settings.hdr);

    if settings.supported_video_formats.is_empty() {
        error!(
            supported_codecs = stream_request.supported_codecs,
            preferred_codecs = stream_request.preferred_codecs,
            "failed to start stream because no compatible video codec is available"
        );
        return Err(AppError::WebRtcClientCodecNotSupported);
    }

    // adjust settings
    let info = client.server_info().await?;

    settings.adjust_for_server(
        info.app_version,
        &info.gfe_version,
        info.server_codec_mode_support,
    )?;

    info!(settings = ?settings, "starting stream");

    // start stream
    let stream = client
        .start_stream(settings, VideoCapabilities::default(), app_id)
        .await?;

    info!("connected to host");

    // send stream start response
    let audio_setup = stream.audio_setup();
    let video_setup = stream.video_setup();

    let response = WebSocketClientboundMessage::Response(WebSocketStreamResponse {
        video_codec: video_setup.format as u32,
        audio_sample_rate: audio_setup.sample_rate,
        audio_channel_count: audio_setup.channel_count,
        audio_streams: audio_setup.streams,
        audio_coupled_streams: audio_setup.coupled_streams,
        audio_samples_per_frame: audio_setup.samples_per_frame,
        audio_mapping: audio_setup.mapping,
        app_name: app_title,
    });
    info!(response = ?response, "sending response to client");

    // send response
    if !send_ws_message(ws_sender, response) {
        error!("failed to send web socket stream response");
        return Err(AppError::StreamClosed);
    }

    // main loop
    if let Err(err) = ws_loop(ws_sender, ws_receiver, stream, control_config).await {
        error!(error = %err, "web socket main loop errored, closing stream");
    }

    Ok(())
}

async fn ws_loop(
    ws_sender: &mut WsSender,
    mut ws_receiver: MessageStream,
    mut stream: MoonlightStream,
    control_config: ControlPacketConfig,
) -> Result<(), AppError> {
    let mut relay_stats_ticker = pin!(interval(Duration::from_secs(1)));

    let mut ping_ticker = pin!(interval(Duration::from_millis(100)));
    let mut delay_controller = DelayController::default();

    let mut dropping_video = false;
    let mut dropping_video_since: Option<Instant> = None;
    let mut pongs_since_drop: u32 = 0;
    let mut video_generation: u64 = 0;
    let mut dropped_video_frames: u32 = 0;
    let mut freeze_count: u32 = 0;
    let mut last_idr_request = Instant::now();
    let mut resumed_at = Instant::now();
    let mut ws_stopped = false;

    loop {
        if !stream.is_alive() {
            break;
        }

        delay_controller.update(Instant::now());

        select! {
            biased;
            // Prioritize incoming client control/input frames so outbound media cannot starve input.
            result = ws_receiver.recv(), if !ws_stopped => {
                ws_stopped = drain_ws_burst(result, &mut ws_receiver, MAX_WS_INCOMING_BURST, |msg| {
                    handle_ws_incoming_message(
                        msg,
                        ws_sender,
                        &mut stream,
                        &control_config,
                        &mut delay_controller,
                        dropping_video_since,
                        &mut pongs_since_drop,
                        &mut last_idr_request,
                    )
                })
                .await;
            }
            // drive the moonlight stream forward
            result = stream.drive() => {
                let event = result?;

                match event {
                    MoonlightStreamEvent::Audio(AudioStreamEvent::OnFrame(frame)) => {
                        if ws_stopped {
                            continue;
                        }

                        let mut buffer = vec![0; 1 + frame.buffer.len()];
                        buffer[1..].copy_from_slice(&frame.buffer);

                        buffer[0] = WebSocketChannel::AUDIO;

                        if matches!(delay_controller.delay_state(Instant::now()), DelayState::Severe) {
                            trace!("dropping audio packet because of congestion");
                            continue;
                        }

                        if !ws_sender.send_priority(WsPriorityData::Bytes(buffer.into())) {
                            warn!("failed to relay audio packet");
                        }
                    }
                    MoonlightStreamEvent::Video(VideoStreamEvent::SignalIdr) => {
                        if let Err(err)=  stream.send_raw(ControlPacket::RequestIdr) {
                            warn!(error = %err, "failed to request idr after the moonlight video stream requested an idr");
                        }
                    }
                    MoonlightStreamEvent::Video(VideoStreamEvent::OnFrame(frame)) => {
                        if ws_stopped {
                            continue;
                        }

                        // TODO: make frame type from video packet public, 2==Idr
                        let is_idr = frame.metadata.frame_type == ServerFrameType::Idr;

                        let now = Instant::now();

                        if let Some(since) = dropping_video_since {
                            // A stalled client is behind, not on a slower link, so only answered pings may move the base.
                            if now.duration_since(since) >= REBASE_AFTER
                                && pongs_since_drop >= 1
                                && delay_controller.queue_delay(now) > RESUME_DELAY
                                && !delay_controller.is_stalled(now)
                            {
                                debug!(queue_delay = ?delay_controller.queue_delay(now), "delay stays high without video, taking it as the new base latency");
                                delay_controller.rebase();
                            }

                            let caught_up = delay_controller.queue_delay(now) <= RESUME_DELAY;

                            if is_idr && caught_up {
                                info!(dropped_for = ?now.duration_since(since), "web socket client caught up, resuming video");

                                dropping_video_since = None;
                                pongs_since_drop = 0;
                                resumed_at = now;
                                dropping_video = false;
                                delay_controller.reset_congestion();
                            } else {
                                // Only request an idr once the queue has drained, an earlier one would be dropped too.
                                if caught_up && now.duration_since(last_idr_request) >= IDR_REQUEST_INTERVAL {
                                    last_idr_request = now;

                                    if let Err(err) = stream.send_raw(ControlPacket::RequestIdr) {
                                        warn!(error = %err, "failed to request idr");
                                    }
                                }
                                dropped_video_frames = dropped_video_frames.saturating_add(1);
                                continue;
                            }
                        } else {
                            let in_resume_grace = now.duration_since(resumed_at) < RESUME_GRACE;
                            if in_resume_grace {
                                // Prevent the post-IDR burst from accruing sustain time during grace.
                                delay_controller.reset_congestion();
                            }

                            let should_drop = match delay_controller.delay_state(now) {
                                DelayState::Normal => false,
                                DelayState::Congested => !in_resume_grace,
                                DelayState::Severe => true,
                            };

                            if should_drop {
                                warn!(
                                    reason = "delay_controller",
                                    queue_delay = ?delay_controller.queue_delay(now),
                                    "web socket client is behind, dropping video until it caught up"
                                );

                                video_generation = video_generation.wrapping_add(1);
                                ws_sender.set_video_generation(video_generation);
                                dropping_video_since = Some(now);
                                pongs_since_drop = 0;
                                dropping_video = true;
                                freeze_count = freeze_count.saturating_add(1);
                                dropped_video_frames = dropped_video_frames.saturating_add(1);
                                continue;
                            }
                        }

                        if dropping_video {
                            dropped_video_frames = dropped_video_frames.saturating_add(1);
                            continue;
                        }

                        // Copy frame into buffer
                        let frame_data_len = frame.buffers.iter().fold(0, |i, frame| i + frame.data.len());
                        let mut packet_buffer = vec![0; 1 + 5 + frame_data_len];

                        {
                            let mut pos = 1 + 5;
                            for buffer in frame.buffers {
                                let new_pos = pos + buffer.data.len();
                                packet_buffer[pos..new_pos].copy_from_slice(&buffer.data);

                                pos = new_pos;
                            }
                        }

                        // TODO: avoid using payloading and depayloading the frame like this
                        // Set other metadata of this packet
                        packet_buffer[0] = WebSocketChannel::VIDEO;
                        packet_buffer[1] = if is_idr {
                            1
                        } else {
                            0
                        };
                        packet_buffer[2..6].copy_from_slice(
                            &(frame.metadata.timestamp.as_micros() as u32).to_be_bytes(),
                        );

                        match ws_sender.try_send_video(video_generation, packet_buffer.into()) {
                            Ok(()) => {}
                            Err(TrySendError::Full(_)) => {
                                warn!(
                                    reason = "send_queue_full",
                                    queue_delay = ?delay_controller.queue_delay(now),
                                    "web socket video send queue is full, dropping video until it caught up"
                                );

                                video_generation = video_generation.wrapping_add(1);
                                ws_sender.set_video_generation(video_generation);
                                dropping_video_since = Some(now);
                                pongs_since_drop = 0;
                                dropping_video = true;
                                freeze_count = freeze_count.saturating_add(1);
                                dropped_video_frames = dropped_video_frames.saturating_add(1);
                            }
                            Err(TrySendError::Closed(_)) => {
                                warn!("failed to relay video packet");
                            }
                        }
                    }
                    MoonlightStreamEvent::Control(ControlStreamEvent::Packet(packet)) => {
                        let mut buffer = vec![0; ControlPacket::MAX_SIZE + 1];

                        buffer[0] = WebSocketChannel::CONTROL;

                        #[allow(clippy::unwrap_used)]
                        let packet_len = packet
                            .serialize(&control_config, buffer[1..].as_mut_array().unwrap())
                            .unwrap();

                        buffer.truncate(1 + packet_len);

                        if !ws_sender.send_priority(WsPriorityData::Bytes(buffer.into())) {
                            warn!(packet = ?packet, "failed to relay control packet");
                        }
                    }
                    _ => {}
                }
            }
            // delay controller
            _ = ping_ticker.tick() => {
                let bytes = delay_controller.on_ping_send(Instant::now());

                if !ws_sender.send_priority(WsPriorityData::Ping(bytes)) {
                    warn!("failed to send ping");
                }
            }
            // relay stats
            _ = relay_stats_ticker.tick() => {
                let rtt = match stream.estimated_rtt() {
                    Ok(value) => value,
                    Err(err) => {
                        warn!(error = %err, "failed to send rtt to client");
                        break;
                    }
                };

                let now = Instant::now();
                send_ws_message(
                    ws_sender,
                    WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::RelayRtt {
                        rtt_ms: rtt.rtt.as_millis() as u32,
                        rtt_variance_ms: rtt.rtt_variance.as_millis() as u32,
                    })
                );
                send_ws_message(
                    ws_sender,
                    WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::WebSocketStats {
                        rtt_ms: delay_controller.latest_rtt().as_millis() as u32,
                        base_rtt_ms: delay_controller.base_rtt().unwrap_or_default().as_millis() as u32,
                        queue_delay_ms: delay_controller.queue_delay(now).as_millis() as u32,
                        dropped_video_frames,
                        freeze_count,
                    })
                );
            }
        }
    }

    Ok(())
}

async fn try_recv_ws_message<S>(ws_receiver: &mut S) -> Option<Option<S::Item>>
where
    S: Stream + Unpin,
{
    poll_fn(|cx| match Pin::new(&mut *ws_receiver).poll_next(cx) {
        Poll::Ready(item) => Poll::Ready(Some(item)),
        Poll::Pending => Poll::Ready(None),
    })
    .await
}

async fn drain_ws_burst<S>(
    first: Option<S::Item>,
    ws_receiver: &mut S,
    max_burst: usize,
    mut handle: impl FnMut(Option<S::Item>) -> bool,
) -> bool
where
    S: Stream + Unpin,
{
    if handle(first) {
        return true;
    }

    for _ in 1..max_burst {
        let Some(next) = try_recv_ws_message(ws_receiver).await else {
            break;
        };
        if handle(next) {
            return true;
        }
    }

    false
}

fn handle_ws_incoming_message(
    message: Option<Result<Message, ProtocolError>>,
    ws_sender: &mut WsSender,
    stream: &mut MoonlightStream,
    control_config: &ControlPacketConfig,
    delay_controller: &mut DelayController,
    dropping_video_since: Option<Instant>,
    pongs_since_drop: &mut u32,
    last_idr_request: &mut Instant,
) -> bool {
    let Some(Ok(message)) = message else {
        let _ = stream.disconnect();
        return true;
    };

    match message {
        Message::Binary(message) => {
            if message.is_empty() {
                return false;
            }

            if message[0] == WebSocketChannel::CONTROL {
                let Some(packet) = ControlPacket::deserialize(
                    PacketDirection::ServerBound,
                    control_config,
                    &message[1..],
                ) else {
                    warn!(message = ?message, "received unknown control packet");
                    return false;
                };

                if let Err(err) = stream.send_raw(packet) {
                    warn!(error = %err, "failed to send control packet");
                }
            }
        }
        Message::Text(text) => {
            let message = match serde_json::from_str::<WebSocketServerboundMessage>(&text) {
                Ok(value) => value,
                Err(err) => {
                    warn!(error = %err, "failed to deserialize serverbound web socket message");
                    return false;
                }
            };

            if let WebSocketServerboundMessage::Stats(StreamStatsServerboundMessage::Ping(id)) =
                message
            {
                send_ws_message(
                    ws_sender,
                    WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::Pong(id)),
                );
            }
        }
        Message::Pong(bytes) => {
            let now = Instant::now();
            delay_controller.on_pong_receive(&bytes, now);
            delay_controller.update(now);

            if dropping_video_since.is_some() {
                *pongs_since_drop = pongs_since_drop.saturating_add(1);
                if delay_controller.queue_delay(now) <= RESUME_DELAY
                    && now.duration_since(*last_idr_request) >= IDR_REQUEST_INTERVAL
                {
                    *last_idr_request = now;
                    if let Err(err) = stream.send_raw(ControlPacket::RequestIdr) {
                        warn!(error = %err, "failed to request idr");
                    }
                }
            }
        }
        Message::Close(_) => {
            // The client closed the web socket. Stop the host stream,
            // but keep driving it so the host gets a graceful
            // disconnect, and stop relaying video and audio to the
            // closed connection.
            info!("client closed the web socket, stopping the host stream");
            let _ = stream.disconnect();
            return true;
        }
        _ => {}
    }

    false
}

fn send_ws_message(sender: &mut WsSender, message: WebSocketClientboundMessage) -> bool {
    trace!(message = ?message, "sending text message to client");

    let text = match serde_json::to_string(&message) {
        Ok(value) => value,
        Err(err) => {
            warn!(error = %err, "failed to send web socket message");
            return false;
        }
    };

    if !sender.send_priority(WsPriorityData::Text(text)) {
        warn!("failed to send web socket message");
        return false;
    }

    true
}

fn resolve_supported_video_formats(supported_codecs: u32, preferred_codecs: u32) -> VideoFormats {
    let supported = VideoFormats::from_bits_retain(supported_codecs);
    let preferred = VideoFormats::from_bits_retain(preferred_codecs);

    if preferred.is_empty() {
        supported
    } else {
        supported & preferred
    }
}

fn filter_video_formats_for_hdr(formats: VideoFormats, hdr: bool) -> VideoFormats {
    if hdr {
        formats
    } else {
        formats & !VideoFormats::MASK_10BIT
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preferred_codecs_zero_uses_all_supported_codecs() {
        let supported = (VideoFormats::H264 | VideoFormats::H265 | VideoFormats::AV1_MAIN8).bits();

        assert_eq!(
            resolve_supported_video_formats(supported, 0),
            VideoFormats::H264 | VideoFormats::H265 | VideoFormats::AV1_MAIN8
        );
    }

    #[test]
    fn preferred_codecs_filters_supported_codecs() {
        let supported = 63233;
        let preferred = (VideoFormats::H264 | VideoFormats::H264_HIGH8_444).bits();

        let resolved = resolve_supported_video_formats(supported, preferred);
        assert_eq!(resolved, VideoFormats::H264);
        assert!(!resolved.contains(VideoFormats::AV1_MAIN8));
        assert!(!resolved.contains(VideoFormats::H265));
    }

    #[test]
    fn preferred_codecs_does_not_enable_unsupported_codecs() {
        let supported = VideoFormats::H264.bits();
        let preferred = (VideoFormats::H264 | VideoFormats::AV1_MAIN8).bits();

        assert_eq!(
            resolve_supported_video_formats(supported, preferred),
            VideoFormats::H264
        );
    }

    #[test]
    fn preferred_codecs_disjoint_from_supported_returns_empty() {
        let supported = VideoFormats::H264.bits();
        let preferred = VideoFormats::AV1_MAIN8.bits();

        assert!(resolve_supported_video_formats(supported, preferred).is_empty());
    }

    #[test]
    fn filter_video_formats_for_hdr_strips_10bit_when_sdr() {
        let formats = VideoFormats::H264
            | VideoFormats::H265
            | VideoFormats::H265_MAIN10
            | VideoFormats::H265_REXT8_444
            | VideoFormats::H265_REXT10_444
            | VideoFormats::AV1_MAIN8
            | VideoFormats::AV1_MAIN10
            | VideoFormats::AV1_HIGH8_444
            | VideoFormats::AV1_HIGH10_444;

        assert_eq!(
            filter_video_formats_for_hdr(formats, false),
            VideoFormats::H264
                | VideoFormats::H265
                | VideoFormats::H265_REXT8_444
                | VideoFormats::AV1_MAIN8
                | VideoFormats::AV1_HIGH8_444
        );
        assert_eq!(filter_video_formats_for_hdr(formats, true), formats);
    }

    #[tokio::test]
    async fn ws_sender_prioritizes_control_and_drops_stale_video_generations() {
        let (sender, mut priority_rx, mut video_rx, video_gen) = WsSender::channel();

        // Queue stale video frame (gen 0), then bump generation to 1 and enqueue a fresh IDR.
        sender
            .try_send_video(0, Bytes::from_static(b"stale-v0"))
            .expect("enqueue stale video frame");
        sender.set_video_generation(1);
        sender
            .try_send_video(1, Bytes::from_static(b"fresh-v1"))
            .expect("enqueue fresh video frame");
        assert!(sender.send_priority(WsPriorityData::Ping(Bytes::from_static(b"p1"))));

        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let mut done_tx = Some(done_tx);
        let mut sent = Vec::new();
        {
            let loop_fut =
                run_ws_sender_loop(&mut priority_rx, &mut video_rx, &video_gen, async |msg| {
                    sent.push(msg);
                    if sent.len() == 2
                        && let Some(tx) = done_tx.take()
                    {
                        let _ = tx.send(());
                    }
                    true
                });
            tokio::select! {
                _ = loop_fut => {},
                _ = done_rx => {},
                _ = tokio::time::sleep(Duration::from_secs(1)) => {
                    panic!("sender loop did not emit expected messages in time");
                }
            }
        }
        drop(sender);

        assert_eq!(
            sent,
            vec![
                WsOutgoing::Ping(Bytes::from_static(b"p1")),
                WsOutgoing::Binary(Bytes::from_static(b"fresh-v1")),
            ]
        );
    }

    #[test]
    fn ws_sender_video_queue_is_bounded() {
        let (sender, _priority_rx, _video_rx, _video_gen) = WsSender::channel();

        for i in 0..VIDEO_SEND_QUEUE_CAPACITY {
            assert!(sender.try_send_video(0, Bytes::from(vec![i as u8])).is_ok());
        }

        assert!(matches!(
            sender.try_send_video(0, Bytes::from_static(b"overflow")),
            Err(TrySendError::Full(_))
        ));
    }

    #[tokio::test]
    async fn drain_ws_burst_caps_batch_and_stops_on_disconnect() {
        struct QueueStream {
            items: std::collections::VecDeque<u32>,
        }

        impl Stream for QueueStream {
            type Item = u32;

            fn poll_next(
                mut self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> Poll<Option<Self::Item>> {
                match self.items.pop_front() {
                    Some(v) => Poll::Ready(Some(v)),
                    None => Poll::Pending,
                }
            }
        }

        let mut stream = QueueStream {
            items: (1..=40).collect(),
        };
        let mut seen = Vec::new();
        let stopped = drain_ws_burst(Some(0), &mut stream, MAX_WS_INCOMING_BURST, |v| {
            let Some(v) = v else {
                return true;
            };
            seen.push(v);
            false
        })
        .await;
        assert!(!stopped);
        assert_eq!(seen.len(), MAX_WS_INCOMING_BURST);
        assert_eq!(seen.first(), Some(&0));
        assert_eq!(seen.last(), Some(&31));
        assert_eq!(stream.items.len(), 9);

        // Stop immediately when handler signals disconnect.
        let mut seen_stop = Vec::new();
        let stopped = drain_ws_burst(Some(100), &mut stream, MAX_WS_INCOMING_BURST, |v| {
            let Some(v) = v else {
                return true;
            };
            seen_stop.push(v);
            v == 33
        })
        .await;
        assert!(stopped);
        assert_eq!(seen_stop, vec![100, 32, 33]);
        assert_eq!(stream.items.front(), Some(&34));
    }
}
