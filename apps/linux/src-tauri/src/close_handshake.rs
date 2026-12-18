use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long one renderer gets to flush its debounced composer draft.
pub const DRAFT_FLUSH_TIMEOUT: Duration = Duration::from_millis(2_000);
/// Upper bound for the whole close handshake before the window is forced shut.
pub const QUIT_FLUSH_TIMEOUT: Duration = Duration::from_millis(5_000);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlushOutcome {
    Acknowledged,
    TimedOut,
    Disconnected,
}

struct PendingAck {
    request_id: u64,
    sender: SyncSender<()>,
    deadline: Instant,
}

pub struct CloseHandshake {
    closing: AtomicBool,
    next_request_id: AtomicU64,
    pending: Mutex<Option<PendingAck>>,
}

impl CloseHandshake {
    pub fn new() -> Self {
        Self {
            closing: AtomicBool::new(false),
            next_request_id: AtomicU64::new(1),
            pending: Mutex::new(None),
        }
    }

    /// Starts the close handshake once. Repeated close requests are ignored so a second
    /// click cannot start another flush while the first is still waiting.
    pub fn begin_close(&self, hard_timeout: Duration) -> Option<(u64, Receiver<()>)> {
        if self.closing.swap(true, Ordering::SeqCst) {
            return None;
        }
        let request_id = self.next_request_id.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = mpsc::sync_channel(1);
        let pending = PendingAck {
            request_id,
            sender,
            deadline: Instant::now() + hard_timeout,
        };
        match self.pending.lock() {
            Ok(mut slot) => *slot = Some(pending),
            Err(_) => return None,
        }
        Some((request_id, receiver))
    }

    pub fn acknowledge(&self, request_id: u64) -> bool {
        let pending = match self.pending.lock() {
            Ok(mut slot) => match slot.as_ref() {
                Some(current) if current.request_id == request_id => slot.take(),
                _ => None,
            },
            Err(_) => None,
        };
        let Some(pending) = pending else {
            return false;
        };
        let _ = pending.sender.try_send(());
        true
    }

    /// Waits for the renderer acknowledgement, capped both by the per-flush timeout and
    /// by the hard close deadline started when the close was requested.
    pub fn wait_for_ack(
        &self,
        request_id: u64,
        receiver: &Receiver<()>,
        per_flush_timeout: Duration,
    ) -> FlushOutcome {
        let wait = match self.pending.lock() {
            Ok(slot) => match slot.as_ref() {
                Some(pending) if pending.request_id == request_id => {
                    let remaining = pending.deadline.saturating_duration_since(Instant::now());
                    Some(per_flush_timeout.min(remaining))
                }
                _ => None,
            },
            Err(_) => None,
        };
        let Some(wait) = wait else {
            return FlushOutcome::TimedOut;
        };
        let outcome = if wait.is_zero() {
            FlushOutcome::TimedOut
        } else {
            match receiver.recv_timeout(wait) {
                Ok(()) => FlushOutcome::Acknowledged,
                Err(RecvTimeoutError::Timeout) => FlushOutcome::TimedOut,
                Err(RecvTimeoutError::Disconnected) => FlushOutcome::Disconnected,
            }
        };
        if outcome != FlushOutcome::Acknowledged {
            if let Ok(mut slot) = self.pending.lock() {
                let still_current = slot
                    .as_ref()
                    .is_some_and(|pending| pending.request_id == request_id);
                if still_current {
                    *slot = None;
                }
            }
        }
        outcome
    }

    #[allow(dead_code)]
    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }
}

impl Default for CloseHandshake {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn close_request_acknowledges_the_matching_id_only() {
        let handshake = CloseHandshake::new();
        let (request_id, receiver) = handshake
            .begin_close(Duration::from_millis(500))
            .expect("first close begins");
        assert!(!handshake.acknowledge(request_id + 1));
        assert!(handshake.acknowledge(request_id));
        assert!(receiver.try_recv().is_ok());
        assert!(!handshake.acknowledge(request_id));
    }

    #[test]
    fn second_close_request_is_ignored_while_flushing() {
        let handshake = CloseHandshake::new();
        assert!(handshake.begin_close(Duration::from_millis(500)).is_some());
        assert!(handshake.is_closing());
        assert!(handshake.begin_close(Duration::from_millis(500)).is_none());
    }

    #[test]
    fn wait_returns_when_the_renderer_acknowledges() {
        let handshake = std::sync::Arc::new(CloseHandshake::new());
        let (request_id, receiver) = handshake
            .begin_close(Duration::from_millis(500))
            .expect("close begins");
        let acknowledger = handshake.clone();
        let thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            assert!(acknowledger.acknowledge(request_id));
        });
        let started = Instant::now();
        let outcome =
            handshake.wait_for_ack(request_id, &receiver, Duration::from_millis(200));
        assert_eq!(outcome, FlushOutcome::Acknowledged);
        assert!(started.elapsed() < Duration::from_millis(150));
        thread.join().expect("acknowledger exits");
    }

    #[test]
    fn wait_times_out_at_the_per_flush_budget() {
        let handshake = CloseHandshake::new();
        let (request_id, receiver) = handshake
            .begin_close(Duration::from_millis(500))
            .expect("close begins");
        let started = Instant::now();
        let outcome =
            handshake.wait_for_ack(request_id, &receiver, Duration::from_millis(40));
        let elapsed = started.elapsed();
        assert_eq!(outcome, FlushOutcome::TimedOut);
        assert!(elapsed >= Duration::from_millis(30));
        assert!(elapsed < Duration::from_millis(300));
        assert!(!handshake.acknowledge(request_id));
    }

    #[test]
    fn hard_timeout_caps_a_longer_per_flush_budget() {
        let handshake = CloseHandshake::new();
        let (request_id, receiver) = handshake
            .begin_close(Duration::from_millis(40))
            .expect("close begins");
        let started = Instant::now();
        let outcome =
            handshake.wait_for_ack(request_id, &receiver, Duration::from_millis(500));
        let elapsed = started.elapsed();
        assert_eq!(outcome, FlushOutcome::TimedOut);
        assert!(elapsed >= Duration::from_millis(20));
        assert!(elapsed < Duration::from_millis(300));
    }
}
