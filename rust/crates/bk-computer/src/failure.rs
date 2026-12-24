//! The sentences a live session ends with. Only local labels cross the session boundary: provider messages, socket close reasons and
//! parser errors can contain private screen or command data.
//!
//! Follows computer-failure.mjs.

use bk_base::Error;

/// The code of an error made by [`live_failure`].
pub const LIVE_FAILURE: &str = "LIVE_FAILURE";

const REASONS: &[(&str, &str)] = &[
    ("session", "The live session stopped."),
    ("channel", "The live model connection stopped."),
    ("command", "The computer model sent an invalid command."),
    ("duplicate", "The computer model repeated a command ID."),
    ("limit", "The computer model sent too many commands."),
    ("frame", "The screen capture returned an invalid frame."),
    ("changing", "The screen is changing faster than the model can respond."),
    ("gemini", "Gemini Live stopped."),
    ("setup", "Gemini Live could not start the session."),
    ("timeout", "Gemini Live timed out during setup."),
    ("connection", "The Gemini Live connection failed."),
    ("closed", "The Gemini Live connection closed."),
    ("busy", "Gemini Live could not keep up with screen updates."),
    ("access", "Gemini Live is no longer connected in Voice."),
    ("provider", "Gemini Live reported an error."),
    ("quota", "Gemini Live reached a rate or quota limit."),
    ("denied", "Gemini Live denied access."),
    ("request", "Gemini Live rejected the request."),
    ("ended", "Gemini Live ended the session."),
    ("interrupted", "Gemini Live interrupted the response."),
    ("canceled", "Gemini Live canceled the command."),
    ("empty", "Gemini Live finished its turn without a command."),
    ("pending", "Gemini Live sent another command before receiving the previous result."),
    ("tool", "Gemini Live sent an invalid tool call."),
    ("event", "Gemini Live sent an unreadable event."),
];

/// The error a live session ends with, by its code. An unknown code says the session stopped.
pub fn live_failure(code: &str) -> Error {
    let reason = REASONS.iter().find(|(known, _)| *known == code).map_or(REASONS[0].1, |(_, reason)| reason);
    Error::coded(LIVE_FAILURE, format!("{reason} Check the screen before continuing."))
}

/// Whether the error was made by [`live_failure`].
pub fn is_live_failure(error: &Error) -> bool {
    error.code() == Some(LIVE_FAILURE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_code_has_its_sentence_and_a_strange_one_the_general_sentence() {
        assert_eq!(live_failure("frame").message(), "The screen capture returned an invalid frame. Check the screen before continuing.");
        assert_eq!(live_failure("nothing").message(), "The live session stopped. Check the screen before continuing.");
        assert!(is_live_failure(&live_failure("tool")) && !is_live_failure(&Error::new("x")));
    }
}
