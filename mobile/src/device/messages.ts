import { Alert, AppState } from "react-native";
import { describeOutcome, messageSheet, MESSAGE_TYPES, type MessageRecipient, type StagedAttachment } from "../../modules/botkins-messages";
import { callHost } from "@/state/link";
import {unscopeId} from '@/state/unified';
import { contactCandidates } from "./contacts";
import type { RunContext } from "./run";
import { checkArgs, DeviceError, optString, optStringList, reqString } from "./args";
import { argsOf } from "./tools";

async function recipient(name:string):Promise<MessageRecipient> {
  const options = await contactCandidates(name);
  if (!options.length || options.length > 8) throw new DeviceError("No clear match. Use a more specific name or leave the recipient blank.");
  const selected = options.length===1 ? options[0] : await new Promise<typeof options[number] | null>(done => {
    Alert.alert("Choose a number", "Only the selected number goes to Messages.", [
      ...options.map(item=>({text:item.label,onPress:()=>done(item)})),{text:"Cancel",style:"cancel",onPress:()=>done(null)},
    ]);
  });
  if (!selected) throw new DeviceError("Recipient selection cancelled.");
  return {kind:"contact",contactId:selected.contactId,number:selected.number};
}

export async function composeMessage(raw:unknown, context:RunContext) {
  const args = checkArgs(raw,argsOf("phone_messages_compose"));
  const body = reqString(args,"body",10000);
  const name = optString(args,"contact",160)?.trim();
  const to = optStringList(args,"to",20) ?? [];
  if (name && to.length) throw new DeviceError("Use either a contact or numbers, not both.");
  const current = () => context.attended && context.agent && context.host && context.askId && context.isCurrent?.() && AppState.currentState==="active";
  if (!current()) throw new DeviceError("Open Botkins on your iPhone to prepare the draft.");
  const recipients:MessageRecipient[]=name ? [await recipient(name)] : to.map(number=>({kind:"number",number}));
  const attachments: StagedAttachment[]=[];
  try {
    if (args.picture != null) {
      if (!current()) throw new DeviceError("The draft expired.");
      const file=await callHost<{name:string;data:string}>(context.host!,"link.device.file",unscopeId(context.askId!));
      const ext=file.name.split(".").pop()!.toLowerCase();
      const type=Object.entries(MESSAGE_TYPES).find(([mime,exts])=>mime.startsWith("image/") && (exts as readonly string[]).includes(ext))?.[0];
      if (!type || file.name!==args.picture) throw new DeviceError("Choose a supported photo for this text.");
      const result=await messageSheet.stage({name:file.name,type,data:Uint8Array.from(atob(file.data), c => c.charCodeAt(0))});
      if (!result.ok) throw new DeviceError("The photo couldn't be attached. No draft opened.");
      attachments.push(result.attachment);
    }
    if (!current()) throw new DeviceError("The draft expired.");
    const outcome=await messageSheet.compose(messageSheet.personRequest(),{recipients,body,attachments});
    // The whole answer: a bot, and a report of its words, can tell what was in the way.
    return {...outcome,message:describeOutcome(outcome)};
  } finally { await messageSheet.discard(attachments); }
}
