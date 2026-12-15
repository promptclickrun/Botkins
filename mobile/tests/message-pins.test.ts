import { MessagePins } from "../link-host/message-pins.mjs";
import * as team from "../link-host/team.mjs";
import { messagePinTests } from "../../desktop/test/fixtures/message-pins.mjs";

messagePinTests(MessagePins, team);
