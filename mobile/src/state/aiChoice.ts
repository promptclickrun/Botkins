import { Alert, AppState, Platform } from 'react-native';
import { keep, readKept } from './keep';

const key='phone.aiDisclosures.v1';
let generation=0;
let withdrawn=false;
let serial:Promise<unknown>=Promise.resolve();
const listeners = new Set<()=>void>();
export function onWithdrawal(stop:()=>void){listeners.add(stop);return ()=>{listeners.delete(stop);};}
export async function withdrawAI() {
  generation++;
  withdrawn=true;
  for(const stop of listeners)stop();
  await keep(key,'[]');
  withdrawn=false;
}
export function authorizeAI(host:string,recipient:string,scope:'voice'|'screen'|'chat') {
  if(Platform.OS!=='ios') return Promise.resolve(true);
  const version=generation;
  const op=serial.then(async()=>{
    if(!host || !recipient || withdrawn || generation!==version)return false;
    const id=JSON.stringify([host,recipient,scope]);
    const saved=JSON.parse(await readKept(key) || '[]') as string[];
    if(!Array.isArray(saved))return false;
    if(saved.includes(id)) return generation===version;
    if(AppState.currentState!=='active')return false;
    const detail=scope==='screen'?'Your question, recent guidance and the shared view go through your paired computer for screen assistance. Other apps and notifications may be visible.':scope==='voice'?'Your microphone audio, conversation context and tool replies may go directly to the voice service, including guidance about your screen.':'Your messages, selected files and permitted tool results go through your paired computer to answer your questions.';
    const yes=await new Promise<boolean>(done=>Alert.alert(`Share with ${recipient}?`,`${detail} Provider retention policies apply. Change this in Device access.`,[{text:'Not now',style:'cancel',onPress:()=>done(false)},{text:'Allow',onPress:()=>done(true)}],{cancelable:true,onDismiss:()=>done(false)}));
    if(!yes || version!==generation || AppState.currentState!=='active')return false;
    await keep(key,JSON.stringify([...saved.slice(-15),id]));
    if(version!==generation){await keep(key,'[]');return false;}
    return true;
  }).catch(()=>false);
  serial=op;
  return op;
}
