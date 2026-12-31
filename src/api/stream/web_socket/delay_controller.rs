use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};

use bytes::Bytes;
use tokio::time::Instant;
use tracing::{debug, trace, warn};

const LATENCY_WINDOW: Duration = Duration::from_secs(10);
const PING_TIMEOUT: Duration = Duration::from_secs(5);

// Thresholds for the queue delay: the round trip above the baseline round trip in the window.
// Comparing against the baseline keeps links with a high steady latency from looking congested.
const CONGESTED_THRESHOLD: Duration = Duration::from_millis(180);
// Require queue delay to stay above CONGESTED_THRESHOLD for this long before dropping video,
// so transient frame/network bursts do not trigger a freeze + IDR storm loop.
const CONGESTED_SUSTAIN: Duration = Duration::from_millis(350);
const SEVERE_THRESHOLD: Duration = Duration::from_millis(500);

#[derive(Debug)]
pub enum DelayState {
    Normal,
    Congested,
    Severe,
}

/// Cached baseline round trip so hot-path checks avoid cloning and sorting the rolling window.
#[derive(Debug, Default)]
pub struct DelayController {
    current_ping: u64,
    /// marks the start of the pings
    pings: HashMap<u64, Instant>,
    /// recent rtts
    rtts: VecDeque<(Instant, Duration)>,
    /// cached 10th percentile (or min for <5 samples) of `rtts`
    cached_base_rtt: Option<Duration>,
    /// when queue delay first stayed at or above CONGESTED_THRESHOLD
    congested_since: Option<Instant>,
}

impl DelayController {
    pub fn on_ping_send(&mut self, time: Instant) -> Bytes {
        let current_ping = self.current_ping;
        self.pings.insert(current_ping, time);
        trace!(id = %current_ping, "sending ping with id");

        self.current_ping = self.current_ping.wrapping_add(1);

        Bytes::copy_from_slice(&current_ping.to_le_bytes())
    }
    pub fn on_pong_receive(&mut self, bytes: &[u8], time: Instant) {
        if bytes.len() < size_of::<u64>() {
            return;
        }

        let id = u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]);

        let Some(ping_send) = self.pings.remove(&id) else {
            debug!(id = %id, "received pong packet with an invalid ping id");
            return;
        };

        // Prune older unanswered pings once a newer pong arrives so a single skipped ping
        // cannot hold queue_delay high until PING_TIMEOUT.
        self.pings.retain(|&ping_id, _| {
            let is_older = ping_id != id && id.wrapping_sub(ping_id) < (u64::MAX / 2);
            !is_older
        });

        let Some(elapsed) = time.checked_duration_since(ping_send) else {
            warn!("received pong timestamp precedes ping timestamp");
            return;
        };
        trace!(%id, send = ?ping_send, elapsed = ?elapsed, "received ping");

        self.rtts.push_back((time, elapsed));
        self.recompute_base_rtt();
    }

    pub fn update(&mut self, now: Instant) {
        // Drop pings that have timed out.
        self.pings.retain(|_, sent| {
            let elapsed = now.checked_duration_since(*sent);
            let retain = elapsed.is_some_and(|elapsed| elapsed <= PING_TIMEOUT);

            if !retain {
                debug!(now = ?now, ping_sent = ?*sent, elapsed = ?elapsed, timeout = ?PING_TIMEOUT, "dropping ping because it took too long to receive");
            }

            retain
        });

        // Keep only latency samples within the rolling window.
        let mut popped = false;
        while self.rtts.front().is_some_and(|&(received, _)| {
            now.checked_duration_since(received)
                .is_some_and(|age| age > LATENCY_WINDOW)
        }) {
            self.rtts.pop_front();
            popped = true;
        }
        if popped {
            self.recompute_base_rtt();
        }

        if self.queue_delay(now) >= CONGESTED_THRESHOLD {
            self.congested_since.get_or_insert(now);
        } else {
            self.congested_since = None;
        }
    }

    pub fn delay_state(&self, now: Instant) -> DelayState {
        let queue_delay = self.queue_delay(now);

        if queue_delay >= SEVERE_THRESHOLD {
            DelayState::Severe
        } else if queue_delay >= CONGESTED_THRESHOLD
            && self.congested_since.is_some_and(|since| {
                now.checked_duration_since(since)
                    .is_some_and(|elapsed| elapsed >= CONGESTED_SUSTAIN)
            })
        {
            DelayState::Congested
        } else {
            DelayState::Normal
        }
    }

    /// How much longer than the baseline round trip in the window the current round trip is.
    /// This is the time data waits in queues on the way to the client.
    pub fn queue_delay(&self, now: Instant) -> Duration {
        let Some(base) = self.base_rtt() else {
            // Before the first pong establishes a baseline, avoid misclassifying
            // normal high-RTT links as congested unless a ping is severely overdue.
            let oldest = self.oldest_unanswered(now);
            return if oldest >= SEVERE_THRESHOLD {
                oldest
            } else {
                Duration::ZERO
            };
        };

        // A ping that has not been answered yet is at least as late as it is old,
        // so a growing backlog is noticed before its pong arrives.
        self.latest_rtt()
            .max(self.oldest_unanswered(now))
            .saturating_sub(base)
    }

    /// The client stopped answering pings: the oldest unanswered ping is well past the latest round trip.
    pub fn is_stalled(&self, now: Instant) -> bool {
        self.oldest_unanswered(now) > self.latest_rtt() + CONGESTED_THRESHOLD
    }

    /// Clears sustained congestion tracking (for example after resuming or rebasing).
    pub fn reset_congestion(&mut self) {
        self.congested_since = None;
    }

    fn oldest_unanswered(&self, now: Instant) -> Duration {
        self.pings
            .values()
            .filter_map(|sent| now.checked_duration_since(*sent))
            .max()
            .unwrap_or_default()
    }

    pub fn latest_rtt(&self) -> Duration {
        self.rtts.back().map(|(_, rtt)| *rtt).unwrap_or_default()
    }

    /// Baseline round trip in the window. Uses the minimum for small sample counts and
    /// the 10th percentile once 5+ samples exist so a single low outlier cannot poison the baseline.
    pub fn base_rtt(&self) -> Option<Duration> {
        self.cached_base_rtt
    }

    fn recompute_base_rtt(&mut self) {
        self.cached_base_rtt = if self.rtts.is_empty() {
            None
        } else if self.rtts.len() < 5 {
            self.rtts.iter().map(|(_, rtt)| *rtt).min()
        } else {
            let mut samples: Vec<Duration> = self.rtts.iter().map(|(_, rtt)| *rtt).collect();
            samples.sort_unstable();
            Some(samples[samples.len() / 10])
        };
    }

    /// Takes the latest round trip as the new base round trip. Used when the round trip stays high
    /// although nothing is queued anymore, which means the latency of the link itself changed.
    pub fn rebase(&mut self) {
        let len = self.rtts.len();
        self.rtts.drain(..len.saturating_sub(1));
        self.recompute_base_rtt();
        self.reset_congestion();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(controller: &mut DelayController, sent: Instant, rtt_ms: u64) -> Instant {
        let id = controller.on_ping_send(sent);
        let received = sent + Duration::from_millis(rtt_ms);
        controller.on_pong_receive(&id, received);
        controller.update(received);
        received
    }

    #[test]
    fn queue_delay_is_relative_to_lowest_rtt() {
        let mut controller = DelayController::default();
        let start = Instant::now();

        // A high but steady latency link is not congested.
        let now = sample(&mut controller, start, 220);
        assert!(matches!(controller.delay_state(now), DelayState::Normal));

        // A round trip 300ms above the base starts congestion tracking but does not trip immediately.
        let now = sample(&mut controller, now, 520);
        assert!(matches!(controller.delay_state(now), DelayState::Normal));

        // After staying above CONGESTED_THRESHOLD for CONGESTED_SUSTAIN it becomes Congested.
        let sustained = now + CONGESTED_SUSTAIN;
        controller.update(sustained);
        assert!(matches!(
            controller.delay_state(sustained),
            DelayState::Congested
        ));

        // After a rebase the latest round trip is the new base and congestion is cleared.
        controller.rebase();
        assert!(matches!(
            controller.delay_state(sustained),
            DelayState::Normal
        ));
    }

    #[test]
    fn transient_jitter_spike_does_not_trigger_congestion() {
        let mut controller = DelayController::default();
        let mut now = Instant::now();
        now = sample(&mut controller, now, 40);

        // 220ms queue delay spike lasting 200ms (< 350ms sustain).
        now = sample(&mut controller, now, 260);
        assert!(matches!(controller.delay_state(now), DelayState::Normal));

        let mid = now + Duration::from_millis(200);
        controller.update(mid);
        assert!(matches!(controller.delay_state(mid), DelayState::Normal));

        // Recovery clears the pending congestion timer.
        let recovered = sample(&mut controller, mid, 60);
        assert!(matches!(
            controller.delay_state(recovered),
            DelayState::Normal
        ));
        let later = recovered + Duration::from_millis(500);
        controller.update(later);
        assert!(matches!(controller.delay_state(later), DelayState::Normal));
    }

    #[test]
    fn sustained_congestion_triggers_after_sustain_window() {
        let mut controller = DelayController::default();
        let mut now = Instant::now();
        now = sample(&mut controller, now, 40);

        // Queue delay stays at 220ms across multiple pings.
        let t0 = sample(&mut controller, now, 260);
        assert!(matches!(controller.delay_state(t0), DelayState::Normal));

        let t1 = sample(&mut controller, t0, 260);
        assert!(t1.duration_since(t0) >= Duration::from_millis(260));
        assert!(matches!(controller.delay_state(t1), DelayState::Normal));

        let t2 = sample(&mut controller, t1, 260);
        assert!(t2.duration_since(t0) >= CONGESTED_SUSTAIN);
        assert!(matches!(controller.delay_state(t2), DelayState::Congested));
    }

    #[test]
    fn low_rtt_outlier_does_not_poison_base_rtt() {
        let mut controller = DelayController::default();
        let mut now = Instant::now();

        // One anomalously low sample followed by normal 120ms RTT samples.
        now = sample(&mut controller, now, 20);
        for _ in 0..9 {
            now = sample(&mut controller, now, 120);
        }

        // With 10 samples, 10th percentile is index 1 (120ms), not the 20ms outlier.
        assert_eq!(controller.base_rtt(), Some(Duration::from_millis(120)));
        assert_eq!(controller.queue_delay(now), Duration::ZERO);
    }

    #[test]
    fn startup_before_first_pong_does_not_false_trigger() {
        let mut controller = DelayController::default();
        let start = Instant::now();

        controller.on_ping_send(start);

        let at_250 = start + Duration::from_millis(250);
        controller.update(at_250);
        assert_eq!(controller.queue_delay(at_250), Duration::ZERO);
        assert!(matches!(controller.delay_state(at_250), DelayState::Normal));

        let at_500 = start + SEVERE_THRESHOLD;
        controller.update(at_500);
        assert!(matches!(controller.delay_state(at_500), DelayState::Severe));
    }

    #[test]
    fn newer_pong_prunes_older_unanswered_pings() {
        let mut controller = DelayController::default();
        let start = Instant::now();

        // First ping is answered to set baseline = 30ms.
        let now = sample(&mut controller, start, 30);

        // Ping #1 is lost / skipped, ping #2 is answered normally.
        let _lost_ping = controller.on_ping_send(now);
        let ping2 = controller.on_ping_send(now + Duration::from_millis(100));
        let pong2_time = now + Duration::from_millis(130);
        controller.on_pong_receive(&ping2, pong2_time);
        controller.update(pong2_time);

        // Even 600ms later, the skipped ping #1 must not create phantom severe delay.
        let later = pong2_time + Duration::from_millis(600);
        controller.update(later);
        assert_eq!(controller.queue_delay(later), Duration::ZERO);
        assert!(matches!(controller.delay_state(later), DelayState::Normal));
    }

    #[test]
    fn rebase_clears_congestion_and_updates_base() {
        let mut controller = DelayController::default();
        let start = Instant::now();

        let now = sample(&mut controller, start, 30);
        let now = sample(&mut controller, now, 250);
        let sustained = now + CONGESTED_SUSTAIN;
        controller.update(sustained);
        assert!(matches!(
            controller.delay_state(sustained),
            DelayState::Congested
        ));

        controller.rebase();
        assert_eq!(controller.base_rtt(), Some(Duration::from_millis(250)));
        assert_eq!(controller.queue_delay(sustained), Duration::ZERO);
        assert!(matches!(
            controller.delay_state(sustained),
            DelayState::Normal
        ));
    }

    #[test]
    fn post_idr_burst_during_resume_grace_does_not_oscillate() {
        let mut controller = DelayController::default();
        let start = Instant::now();

        let now = sample(&mut controller, start, 40);
        let mut t = sample(&mut controller, now, 280);
        // Simulate RESUME_GRACE repeatedly resetting congestion tracking while IDR burst drains.
        for _ in 0..3 {
            controller.reset_congestion();
            t += Duration::from_millis(250);
            controller.update(t);
            assert!(matches!(controller.delay_state(t), DelayState::Normal));
        }

        // Burst drains below threshold before grace ends -> never re-enters Congested.
        let settled = sample(&mut controller, t, 80);
        assert!(matches!(
            controller.delay_state(settled),
            DelayState::Normal
        ));
    }

    #[test]
    fn unanswered_ping_counts_as_delay() {
        let mut controller = DelayController::default();
        let start = Instant::now();
        let now = sample(&mut controller, start, 20);

        controller.on_ping_send(now);
        assert!(matches!(
            controller.delay_state(now + Duration::from_millis(600)),
            DelayState::Severe
        ));
        assert!(controller.is_stalled(now + Duration::from_millis(600)));
        assert!(!controller.is_stalled(now + Duration::from_millis(50)));
    }

    #[test]
    fn cached_base_rtt_updates_when_old_samples_expire() {
        let mut controller = DelayController::default();
        let start = Instant::now();

        let _ = sample(&mut controller, start, 20);
        assert_eq!(controller.base_rtt(), Some(Duration::from_millis(20)));

        let later = start + LATENCY_WINDOW + Duration::from_millis(100);
        let after = sample(&mut controller, later, 80);
        assert_eq!(controller.base_rtt(), Some(Duration::from_millis(80)));
        assert_eq!(controller.queue_delay(after), Duration::ZERO);
    }
}
