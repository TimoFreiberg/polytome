//! Ordered bulk streaming channel (`StreamHub`) for high-throughput byte/JSON streams
//! (PTY output, file watchers, etc.) kept strictly separate from `BridgeEvent`.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pt_bridge::StreamFrame;
use serde_json::Value;
use tokio::sync::Notify;

/// Default bounded frame capacity per subscriber before backpressure overflow triggers.
pub const DEFAULT_STREAM_CAPACITY: usize = 256;

/// Outcome of pushing a single frame to a named stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PushStats {
    pub seq: u64,
    pub delivered: usize,
    pub overflowed: usize,
}

enum PopResult {
    Frame(StreamFrame),
    Empty,
    Done,
}

struct SubscriberQueue {
    capacity: usize,
    frames: VecDeque<StreamFrame>,
    dropped: u64,
    last_dropped_seq: u64,
    closed: Option<(u64, Option<String>)>,
    unsubscribed: bool,
}

impl SubscriberQueue {
    fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            capacity,
            frames: VecDeque::with_capacity(capacity.min(64)),
            dropped: 0,
            last_dropped_seq: 0,
            closed: None,
            unsubscribed: false,
        }
    }

    fn push(&mut self, frame: StreamFrame) -> bool {
        if self.unsubscribed || self.closed.is_some() {
            return false;
        }
        if self.dropped > 0 {
            if self.frames.len() < self.capacity {
                self.frames.push_back(StreamFrame::Overflow {
                    seq: self.last_dropped_seq,
                    dropped: self.dropped,
                });
                self.dropped = 0;
            } else {
                self.dropped += 1;
                self.last_dropped_seq = frame.seq();
                return false;
            }
        }
        if self.frames.len() < self.capacity {
            self.frames.push_back(frame);
            true
        } else {
            self.dropped = 1;
            self.last_dropped_seq = frame.seq();
            false
        }
    }

    fn pop(&mut self) -> PopResult {
        if self.unsubscribed {
            return PopResult::Done;
        }
        if let Some(frame) = self.frames.pop_front() {
            return PopResult::Frame(frame);
        }
        if self.dropped > 0 {
            let dropped = std::mem::take(&mut self.dropped);
            return PopResult::Frame(StreamFrame::Overflow {
                seq: self.last_dropped_seq,
                dropped,
            });
        }
        if let Some((seq, reason)) = self.closed.take() {
            self.unsubscribed = true;
            return PopResult::Frame(StreamFrame::Closed { seq, reason });
        }
        PopResult::Empty
    }
}

struct SubscriberSlot {
    queue: StdMutex<SubscriberQueue>,
    notify: Notify,
}

impl SubscriberSlot {
    fn new(capacity: usize) -> Self {
        Self {
            queue: StdMutex::new(SubscriberQueue::new(capacity)),
            notify: Notify::new(),
        }
    }

    fn push(&self, frame: StreamFrame) -> bool {
        let ok = self.queue.lock().expect("stream lock").push(frame);
        self.notify.notify_one();
        ok
    }

    fn close(&self, seq: u64, reason: Option<String>) {
        let mut q = self.queue.lock().expect("stream lock");
        if !q.unsubscribed && q.closed.is_none() {
            q.closed = Some((seq, reason));
        }
        drop(q);
        self.notify.notify_one();
    }

    fn mark_unsubscribed(&self) {
        let mut q = self.queue.lock().expect("stream lock");
        q.unsubscribed = true;
        q.frames.clear();
        q.closed = None;
        q.dropped = 0;
        drop(q);
        self.notify.notify_one();
    }
}

#[derive(Default)]
struct StreamEntry {
    terminal_exit: Option<String>,
    next_seq: u64,
    subscribers: HashMap<u64, Arc<SubscriberSlot>>,
}

struct HubState {
    next_sub_id: u64,
    streams: HashMap<String, StreamEntry>,
    sub_to_stream: HashMap<u64, String>,
}

struct StreamHubInner {
    default_capacity: usize,
    state: StdMutex<HubState>,
}

impl StreamHubInner {
    fn unsubscribe(&self, subscription_id: u64) -> bool {
        let slot = {
            let mut state = self.state.lock().expect("stream hub lock");
            let Some(stream_name) = state.sub_to_stream.remove(&subscription_id) else {
                return false;
            };
            let mut removed = None;
            if let Some(entry) = state.streams.get_mut(&stream_name) {
                removed = entry.subscribers.remove(&subscription_id);
                if entry.subscribers.is_empty() && entry.next_seq == 0 {
                    state.streams.remove(&stream_name);
                }
            }
            removed
        };
        if let Some(slot) = slot {
            slot.mark_unsubscribed();
            true
        } else {
            false
        }
    }
}

/// Multiplexer for named, ordered bulk streams with per-subscriber bounded queues.
#[derive(Clone)]
pub struct StreamHub {
    inner: Arc<StreamHubInner>,
}

impl Default for StreamHub {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamHub {
    pub fn new() -> Self {
        Self::with_default_capacity(DEFAULT_STREAM_CAPACITY)
    }

    pub fn with_default_capacity(capacity: usize) -> Self {
        Self {
            inner: Arc::new(StreamHubInner {
                default_capacity: capacity.max(1),
                state: StdMutex::new(HubState {
                    next_sub_id: 1,
                    streams: HashMap::new(),
                    sub_to_stream: HashMap::new(),
                }),
            }),
        }
    }

    pub fn subscribe(&self, stream: impl Into<String>) -> StreamSubscription {
        self.subscribe_with_capacity(stream, self.inner.default_capacity)
    }

    pub fn subscribe_with_capacity(
        &self,
        stream: impl Into<String>,
        capacity: usize,
    ) -> StreamSubscription {
        let stream_name = stream.into();
        let slot = Arc::new(SubscriberSlot::new(capacity));
        let id = {
            let mut state = self.inner.state.lock().expect("stream hub lock");
            let id = state.next_sub_id;
            state.next_sub_id += 1;
            let entry = state.streams.entry(stream_name.clone()).or_default();
            if let Some(reason) = &entry.terminal_exit {
                slot.close(entry.next_seq, Some(reason.clone()));
            } else {
                entry.subscribers.insert(id, Arc::clone(&slot));
                state.sub_to_stream.insert(id, stream_name.clone());
            }
            id
        };
        StreamSubscription {
            id,
            stream: stream_name,
            slot,
            hub: Arc::clone(&self.inner),
        }
    }

    pub fn unsubscribe(&self, subscription_id: u64) -> bool {
        self.inner.unsubscribe(subscription_id)
    }

    pub fn push_bytes(&self, stream: &str, bytes: &[u8]) -> PushStats {
        let data_base64 = BASE64.encode(bytes);
        self.push_frame(stream, |seq| StreamFrame::Bytes {
            seq,
            data_base64: data_base64.clone(),
        })
    }

    pub fn push_json(&self, stream: &str, data: Value) -> PushStats {
        self.push_frame(stream, |seq| StreamFrame::Json {
            seq,
            data: data.clone(),
        })
    }

    fn push_frame_locked<F: Fn(u64) -> StreamFrame>(
        state: &mut HubState,
        stream: &str,
        make_frame: F,
    ) -> PushStats {
        let entry = state.streams.entry(stream.to_string()).or_default();
        entry.next_seq += 1;
        let seq = entry.next_seq;
        let (mut delivered, mut overflowed) = (0, 0);
        for slot in entry.subscribers.values() {
            if slot.push(make_frame(seq)) {
                delivered += 1;
            } else {
                overflowed += 1;
            }
        }
        PushStats {
            seq,
            delivered,
            overflowed,
        }
    }

    fn push_frame<F: Fn(u64) -> StreamFrame>(&self, stream: &str, make_frame: F) -> PushStats {
        let mut state = self.inner.state.lock().expect("stream hub lock");
        Self::push_frame_locked(&mut state, stream, make_frame)
    }

    /// Push terminal bytes unless the terminal owner has begun disposal.
    /// Checking `disposing` under the hub lock prevents a buffered flush racing
    /// with `close` from recreating and leaking the removed stream entry.
    pub fn push_terminal_bytes(
        &self,
        stream: &str,
        bytes: &[u8],
        disposing: &std::sync::atomic::AtomicBool,
    ) -> Option<PushStats> {
        if disposing.load(std::sync::atomic::Ordering::SeqCst) {
            return None;
        }
        let data_base64 = BASE64.encode(bytes);
        let mut state = self.inner.state.lock().expect("stream hub lock");
        if disposing.load(std::sync::atomic::Ordering::SeqCst) {
            return None;
        }
        Some(Self::push_frame_locked(&mut state, stream, |seq| {
            StreamFrame::Bytes {
                seq,
                data_base64: data_base64.clone(),
            }
        }))
    }

    /// Push a terminal overflow notification unless the terminal owner has begun disposal.
    pub fn push_terminal_overflow(
        &self,
        stream: &str,
        dropped: u64,
        disposing: &std::sync::atomic::AtomicBool,
    ) -> Option<PushStats> {
        if disposing.load(std::sync::atomic::Ordering::SeqCst) {
            return None;
        }
        let mut state = self.inner.state.lock().expect("stream hub lock");
        if disposing.load(std::sync::atomic::Ordering::SeqCst) {
            return None;
        }
        let dropped = dropped.max(1);
        Some(Self::push_frame_locked(&mut state, stream, |seq| {
            StreamFrame::Overflow { seq, dropped }
        }))
    }

    /// Return the latest sequence number assigned to `stream`, or 0 if none yet.
    pub fn current_seq(&self, stream: &str) -> u64 {
        let state = self.inner.state.lock().expect("stream hub lock");
        state.streams.get(stream).map_or(0, |e| e.next_seq)
    }

    /// Keep the final sequence and reason until the terminal owner calls close.
    /// Check disposal under the same lock so a racing EOF cannot resurrect it.
    pub fn terminal_eof(
        &self,
        stream: &str,
        reason: String,
        disposing: &std::sync::atomic::AtomicBool,
    ) {
        let mut state = self.inner.state.lock().expect("stream hub lock");
        if disposing.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let entry = state.streams.entry(stream.to_owned()).or_default();
        entry.next_seq += 1;
        let seq = entry.next_seq;
        entry.terminal_exit = Some(reason.clone());
        for (id, slot) in std::mem::take(&mut entry.subscribers) {
            state.sub_to_stream.remove(&id);
            slot.close(seq, Some(reason.clone()));
        }
    }

    pub fn close(&self, stream: &str, reason: Option<String>) -> u64 {
        let mut state = self.inner.state.lock().expect("stream hub lock");
        let Some(mut entry) = state.streams.remove(stream) else {
            return 0;
        };
        entry.next_seq += 1;
        let seq = entry.next_seq;
        for (sub_id, slot) in entry.subscribers.drain() {
            state.sub_to_stream.remove(&sub_id);
            slot.close(seq, reason.clone());
        }
        seq
    }

    pub fn subscriber_count(&self, stream: &str) -> usize {
        let state = self.inner.state.lock().expect("stream hub lock");
        state.streams.get(stream).map_or(0, |e| e.subscribers.len())
    }

    #[cfg(test)]
    pub(crate) fn stream_count(&self) -> usize {
        self.inner.state.lock().expect("stream hub lock").streams.len()
    }
}

/// Active subscription handle. Dropping automatically unsubscribes from [`StreamHub`].
pub struct StreamSubscription {
    id: u64,
    stream: String,
    slot: Arc<SubscriberSlot>,
    hub: Arc<StreamHubInner>,
}

impl StreamSubscription {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn stream(&self) -> &str {
        &self.stream
    }

    pub async fn recv(&mut self) -> Option<StreamFrame> {
        loop {
            let notified = self.slot.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match self.slot.queue.lock().expect("stream lock").pop() {
                PopResult::Frame(frame) => return Some(frame),
                PopResult::Done => return None,
                PopResult::Empty => {}
            }
            notified.await;
        }
    }
}

impl Drop for StreamSubscription {
    fn drop(&mut self) {
        self.hub.unsubscribe(self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn silent_terminal_replays_exit_until_disposal() {
        let hub = StreamHub::new();
        let disposing = std::sync::atomic::AtomicBool::new(false);
        hub.terminal_eof("term", "exit:7".into(), &disposing);
        for _ in 0..2 {
            let mut sub = hub.subscribe("term");
            assert_eq!(hub.subscriber_count("term"), 0);
            assert!(matches!(sub.recv().await, Some(StreamFrame::Closed { seq: 1, reason: Some(r) }) if r == "exit:7"));
            assert!(sub.recv().await.is_none());
        }
        disposing.store(true, std::sync::atomic::Ordering::SeqCst);
        hub.close("term", None);
        hub.terminal_eof("term", "eof".into(), &disposing);
        assert!(hub.inner.state.lock().unwrap().streams.is_empty());
    }

    #[tokio::test]
    async fn push_terminal_bytes_after_close_does_not_resurrect_or_leak_stream() {
        let hub = StreamHub::new();
        let disposing = std::sync::atomic::AtomicBool::new(false);
        let mut sub = hub.subscribe("terminal:test");

        let stats = hub
            .push_terminal_bytes("terminal:test", b"live", &disposing)
            .expect("push while active");
        assert_eq!((stats.seq, stats.delivered), (1, 1));
        assert!(matches!(sub.recv().await, Some(StreamFrame::Bytes { seq: 1, .. })));

        // Simulate PtySession::terminate: mark disposing, close stream, then
        // a buffered coalescer/reader flush and EOF arrive afterwards.
        disposing.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(hub.close("terminal:test", Some("closed".into())), 2);
        assert!(matches!(
            sub.recv().await,
            Some(StreamFrame::Closed { seq: 2, reason: Some(r) }) if r == "closed"
        ));

        assert!(hub.push_terminal_bytes("terminal:test", b"late-flush", &disposing).is_none());
        hub.terminal_eof("terminal:test", "eof".into(), &disposing);
        assert_eq!(hub.stream_count(), 0);
        assert!(hub.inner.state.lock().unwrap().streams.is_empty());
    }

    #[tokio::test]
    async fn ordered_bytes_and_json_frames() {
        let hub = StreamHub::new();
        let mut sub = hub.subscribe("pty:1");
        assert_eq!((sub.stream(), hub.subscriber_count("pty:1")), ("pty:1", 1));
        assert_eq!(hub.push_bytes("pty:1", b"hello ").seq, 1);
        assert_eq!(hub.push_json("pty:1", json!({"cols": 80})).seq, 2);
        assert_eq!(hub.push_bytes("pty:1", b"world").seq, 3);

        let StreamFrame::Bytes { seq: 1, data_base64 } = sub.recv().await.unwrap() else {
            panic!("expected bytes frame 1");
        };
        assert_eq!(BASE64.decode(data_base64).unwrap(), b"hello ");
        assert_eq!(
            sub.recv().await,
            Some(StreamFrame::Json { seq: 2, data: json!({"cols": 80}) })
        );
        let StreamFrame::Bytes { seq: 3, data_base64 } = sub.recv().await.unwrap() else {
            panic!("expected bytes frame 3");
        };
        assert_eq!(BASE64.decode(data_base64).unwrap(), b"world");
    }

    #[tokio::test]
    async fn backpressure_overflow_and_close_preserve_order() {
        let hub = StreamHub::new();
        let mut sub = hub.subscribe_with_capacity("watcher:1", 3);
        for i in 1..=8u64 {
            let s = hub.push_json("watcher:1", json!(i));
            assert_eq!(s.overflowed, usize::from(i > 3));
        }
        assert_eq!(sub.recv().await, Some(StreamFrame::Json { seq: 1, data: json!(1) }));
        assert_eq!(sub.recv().await, Some(StreamFrame::Json { seq: 2, data: json!(2) }));
        assert_eq!(hub.push_json("watcher:1", json!(9)).delivered, 1);
        assert_eq!(hub.close("watcher:1", Some("eof".into())), 10);
        assert_eq!(hub.subscriber_count("watcher:1"), 0);

        assert_eq!(sub.recv().await, Some(StreamFrame::Json { seq: 3, data: json!(3) }));
        assert_eq!(sub.recv().await, Some(StreamFrame::Overflow { seq: 8, dropped: 5 }));
        assert_eq!(sub.recv().await, Some(StreamFrame::Json { seq: 9, data: json!(9) }));
        assert_eq!(
            sub.recv().await,
            Some(StreamFrame::Closed { seq: 10, reason: Some("eof".into()) })
        );
        assert_eq!(sub.recv().await, None);
    }

    #[tokio::test]
    async fn unsubscribe_wakes_receiver_and_stops_delivery() {
        let hub = StreamHub::new();
        let mut sub = hub.subscribe("pty:unsub");
        let sub_id = sub.id();
        let waiter = tokio::spawn(async move { sub.recv().await });
        tokio::task::yield_now().await;
        assert!(hub.unsubscribe(sub_id));
        assert!(!hub.unsubscribe(sub_id));
        assert_eq!(hub.subscriber_count("pty:unsub"), 0);
        assert_eq!(waiter.await.unwrap(), None);
        assert_eq!(hub.push_bytes("pty:unsub", b"ignored").delivered, 0);
    }

    #[tokio::test]
    async fn one_megabyte_burst_arrives_in_order_without_overflow() {
        let hub = StreamHub::new();
        let mut sub = hub.subscribe("burst:1mb");
        let payload: Vec<u8> = (0..1024 * 1024).map(|i| (i % 251) as u8).collect();
        for chunk in payload.chunks(16 * 1024) {
            assert_eq!(hub.push_bytes("burst:1mb", chunk).overflowed, 0);
        }
        hub.close("burst:1mb", Some("done".into()));

        let (mut received, mut last_seq, mut closed) = (Vec::with_capacity(payload.len()), 0, false);
        while let Some(frame) = sub.recv().await {
            assert!(frame.seq() > last_seq);
            last_seq = frame.seq();
            match frame {
                StreamFrame::Bytes { data_base64, .. } => {
                    received.extend_from_slice(&BASE64.decode(data_base64).unwrap());
                }
                StreamFrame::Closed { reason, .. } => {
                    assert_eq!(reason.as_deref(), Some("done"));
                    closed = true;
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        assert!(closed && received == payload);
    }
}
