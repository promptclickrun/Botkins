//! The offered line against an answerer on this computer's loopback, which stands for the provider.

use std::time::{Duration, Instant};

use bk_peer::{
    offer::{Line, LineEvent, Offered},
    rtc::WebRtc,
};
use rtc::peer_connection::configuration::setting_engine::SctpMaxMessageSize;
use webrtc::{
    data_channel::DataChannelEvent,
    peer_connection::{
        MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState, RTCSessionDescription, SettingEngineBuilder,
    },
};

struct Answerer {
    gathered: std::sync::Arc<tokio::sync::Notify>,
    channels: tokio::sync::mpsc::UnboundedSender<std::sync::Arc<dyn webrtc::data_channel::DataChannel>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Answerer {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            self.gathered.notify_one();
        }
    }

    async fn on_data_channel(&self, channel: std::sync::Arc<dyn webrtc::data_channel::DataChannel>) {
        let _ = self.channels.send(channel);
    }
}

async fn soon<T>(what: &str, future: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(20), future).await.unwrap_or_else(|_| panic!("no {what}"))
}

type Channel = std::sync::Arc<dyn webrtc::data_channel::DataChannel>;

/// A peer on the loopback that answers the offer, as the provider does, and the channel it gets.
async fn answered(sdp: String, line: &Line) -> (impl PeerConnection + use<>, tokio::sync::mpsc::UnboundedReceiver<Channel>) {
    let gathered = std::sync::Arc::new(tokio::sync::Notify::new());
    let (channels, incoming) = tokio::sync::mpsc::unbounded_channel();
    let mut media = MediaEngine::default();
    media.register_default_codecs().unwrap();
    let answerer = PeerConnectionBuilder::<&str>::new()
        .with_media_engine(media)
        // As large a message as the stack carries, so large pictures pass.
        .with_setting_engine(SettingEngineBuilder::new().with_sctp_max_message_size(SctpMaxMessageSize::Unbounded).build())
        .with_handler(std::sync::Arc::new(Answerer { gathered: gathered.clone(), channels }))
        .with_udp_addrs(vec!["127.0.0.1:0"])
        .build()
        .await
        .unwrap();
    answerer.set_remote_description(RTCSessionDescription::offer(sdp).unwrap()).await.unwrap();
    let answer = answerer.create_answer(None).await.unwrap();
    answerer.set_local_description(answer).await.unwrap();
    soon("answer addresses", gathered.notified()).await;
    let answer = answerer.local_description().await.unwrap().sdp;
    line.answer(answer).await.unwrap();
    (answerer, incoming)
}

/// A line that holds little, so that a test fills it at once.
async fn offered(holding: usize) -> Offered {
    WebRtc::bound_to(vec!["127.0.0.1:0".to_owned()]).holding(holding).offer("oai-events").await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_line_that_is_not_read_ends_with_what_came_in_order_and_holds_no_more_than_its_cap() {
    const CAP: usize = 1_000_000;
    let Offered { sdp, line, mut events } = offered(CAP).await;
    let (answerer, mut incoming) = answered(sdp, &line).await;
    assert!(matches!(soon("open", events.recv()).await, Some(LineEvent::Open)));
    let channel = soon("channel", incoming.recv()).await.unwrap();

    let started = Instant::now();
    for number in 0..30 {
        if channel.send_text(&format!("{number:03}{}", "p".repeat(100_000))).await.is_err() {
            break;
        }
    }
    // Nothing is read meanwhile.
    while line.is_open() {
        assert!(started.elapsed() < Duration::from_secs(2), "the line has not ended");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let mut kept = Vec::new();
    let end = loop {
        match soon("event", events.recv()).await {
            Some(LineEvent::Text(said)) => kept.push(said),
            other => break other,
        }
    };
    assert!(matches!(end, Some(LineEvent::Overrun)), "{end:?}");
    assert!(matches!(soon("end", events.recv()).await, Some(LineEvent::Closed)));
    assert!(!kept.is_empty() && kept.iter().map(|said| said.text.len()).sum::<usize>() <= CAP, "{}", kept.len());
    for (number, said) in kept.iter().enumerate() {
        assert_eq!(&said.text[..3], format!("{number:03}"));
    }
    let _ = answerer.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_line_whose_other_side_stops_taking_refuses_more_than_its_cap_and_ends_at_once() {
    const CAP: usize = 1_000_000;
    let Offered { sdp, line, mut events } = offered(CAP).await;
    // The other side runs on its own, and from when the line is open it runs no more.
    let line = std::sync::Arc::new(line);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let answering = line.clone();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let _answerer = runtime.block_on(async {
            let answerer = answered(sdp, &answering).await;
            let _ = stopped.await;
            answerer
        });
        std::thread::sleep(Duration::from_secs(60));
    });
    assert!(matches!(soon("open", events.recv()).await, Some(LineEvent::Open)));
    stop.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let started = Instant::now();
    let chunk = "p".repeat(60_000);
    let mut taken = 0;
    while line.send(&chunk) {
        taken += 1;
        assert!(line.buffered() <= CAP, "{}", line.buffered());
        assert!(taken < 100, "nothing was refused");
    }
    // It stays refused, from the first time on: nothing the other side holds back is forgotten, and a text that is being
    // handed to the stack counts once.
    let refused = Instant::now();
    while refused.elapsed() < Duration::from_millis(200) {
        assert!(!line.send(&chunk), "one more was taken, {} held", line.buffered());
        assert!(line.buffered() <= CAP && line.buffered() > CAP - 2 * chunk.len(), "{}", line.buffered());
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    line.close();
    assert!(matches!(soon("end", events.recv()).await, Some(LineEvent::Closed)));
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_offered_line_is_answered_and_carries_large_texts_both_ways_until_it_closes() {
    let Offered { sdp, line, mut events } = WebRtc::bound_to(vec!["127.0.0.1:0".to_owned()]).offer("oai-events").await.unwrap();
    // The offer says it only receives sound, names the channel's transport and carries this computer's own address.
    assert!(sdp.contains("m=audio") && sdp.contains("a=recvonly"), "{sdp}");
    assert!(sdp.contains("m=application") && sdp.contains("a=candidate:"), "{sdp}");
    assert!(!line.send("early"), "nothing is sent before the line is open");

    let (answerer, mut incoming) = answered(sdp, &line).await;

    assert!(matches!(soon("open", events.recv()).await, Some(LineEvent::Open)));
    let channel = soon("channel", incoming.recv()).await.unwrap();
    assert_eq!(channel.label().await.unwrap(), "oai-events");
    assert!(channel.ordered().await.unwrap());
    let next = async || loop {
        match soon("message", channel.poll()).await {
            Some(DataChannelEvent::OnMessage(message)) => break message,
            Some(DataChannelEvent::OnClose) | None => panic!("closed"),
            _ => {}
        }
    };
    // A screenshot's size, well over the 64 KiB a channel takes by default.
    let picture = "p".repeat(150_000);
    assert!(line.send("first") && line.send(&picture));
    let (first, second) = (next().await, next().await);
    assert!(first.is_string && &first.data[..] == b"first");
    assert_eq!(second.data.len(), picture.len());
    assert!(!line.send(&"x".repeat(300_000)), "more than the channel carries is refused");

    // The count goes down when the other side takes it, with nothing else sent.
    tokio::time::timeout(Duration::from_secs(5), async {
        while line.buffered() != 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{} bytes still count as waiting", line.buffered()));

    channel.send_text("{\"type\":\"session.created\"}").await.unwrap();
    channel.send_text(&picture).await.unwrap();
    assert!(matches!(soon("text", events.recv()).await, Some(LineEvent::Text(said)) if said.text == "{\"type\":\"session.created\"}"));
    assert!(matches!(soon("large text", events.recv()).await, Some(LineEvent::Text(said)) if said.text.len() == picture.len()));

    line.close();
    assert!(matches!(soon("end", events.recv()).await, Some(LineEvent::Closed)));
    assert!(!line.send("late") && !line.is_open());
    let _ = answerer.close().await;
}
