import { Alert, AppState } from "react-native";
import type { DeviceSource, DeviceSources } from "@/link/types";
import type { Limit } from "@/state/devicePrefs";
import { SOURCE_NAMES } from "./tools";
import { resolve, allowsLevel } from "../../link-host/device-policy.mjs";

export function scopePolicy(sources:DeviceSources, limits:Limit[] = [], host?:string) {
  const scoped = limits.filter(l=>!host || l.host===host);
  const ceiling:Record<string,string> = {...sources};
  const overrides = scoped.map(({host:_host,...l})=>l);
  return {v:2,ceiling,overrides};
}

/** Only advertise a new Home grant to a host that can enforce it. A v1 host
 * rejects the whole policy if even one override uses an unknown choice. */
export function devicePolicyForHost(sources: DeviceSources, limits: Limit[], host: string, homekitV2: boolean) {
  const policy = { ...scopePolicy(sources, limits, host), ...(sources.calendar && { calendarAgenda: true }) };
  if (homekitV2 && sources.homekit) return { ...policy, homekitV2: true, ...(sources.homekit === "interact" && { homeReadback: true }) };
  for (const rule of policy.overrides) if (rule.source === "homekit" && rule.choice === "read") rule.choice = "off";
  return policy;
}

export function grantFor(sources:DeviceSources, limits:Limit[] = [], host:string|undefined, agent:string|undefined, source:DeviceSource, level:string) {
  const policy = scopePolicy(sources,limits,host);
  const grant=resolve(policy,source,{agent});
  return { allowed:allowsLevel(grant,level),ask:grant.ask };
}
export function confirmOnce(bot:string, tool:string, source:DeviceSource, args:unknown, ms:number) {
  if (ms<=0 || AppState.currentState!=="active") return Promise.resolve(false);
  return new Promise<boolean>(done=>{
    const timer=setTimeout(()=>done(false),Math.min(60000,ms));
    const settle=(allow:boolean)=>{clearTimeout(timer);done(allow && AppState.currentState==="active");};
    const detail=JSON.stringify(args);
    if(detail.length>1800){settle(false);return;}
    Alert.alert(`${bot} wants to use ${SOURCE_NAMES[source]}`,`${tool.replace(/^phone_/,"").replaceAll("_"," ")}\n${detail}`,[
      {text:"Don't allow",style:"cancel",onPress:()=>settle(false)}, {text:"Allow once",onPress:()=>settle(true)}
    ],{cancelable:true,onDismiss:()=>settle(false)});
  });
}
