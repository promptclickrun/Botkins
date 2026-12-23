import { create } from 'zustand';
import { callHost } from './link';
import { AI_OFF_ERROR } from '../../link-host/ai-sharing.mjs';
import { authorizeAI, onWithdrawal } from './aiChoice';
import { loadDevicePrefs, useDevicePrefs } from './devicePrefs';
import { screenCapture, type ScreenScope, type ScreenSession } from './screenCapture';
import { unscopeId } from './unified';

type Target={host:string;chatId:string;botId:string};
type Session=Target & {route:string;session:ScreenSession;history:string[]};
type View={active?:Session; still?:string; busy?:string; reply?:string};
export const useAssist=create<View>(()=>({}));
const {getState:get,setState:set}=useAssist;
let serial=0;
const id=()=>`${Date.now()}-${++serial}`;
async function request(t: Target, data: {action: 'route' | 'ask' | 'cancel'; id: string; [key: string]: unknown}) {
  try {
    return await callHost<{route:string;answer?:string}>(t.host,'link.screenAssist',{chatId:unscopeId(t.chatId),botId:unscopeId(t.botId),...data});
  } catch (error) {
    // Link deliberately hides internal failures. Explain the failed step without exposing host details.
    if (error instanceof Error && error.message === "That didn't work on your computer.") {
      if (data.action === 'route') throw Error('Screen sharing couldn’t start. Check the computer-use model on your computer.');
      if (data.action === 'ask') throw Error('Your computer couldn’t answer this screen question. Try again or stop sharing to send a regular message.');
    }
    throw error;
  }
}
const permitted=(t:Target)=> !useDevicePrefs.getState().limits?.some(x=>x.host===t.host && x.source==='screen' && (x.agent==='*'||x.agent===unscopeId(t.botId)) && x.choice==='off');
export function activeFor(host:string,chat:string,bot:string){
  const s=get().active;
  return s && s.host===host && unscopeId(s.chatId)===unscopeId(chat) && unscopeId(s.botId)===unscopeId(bot) ? s : undefined;
}
export function cancelQuestion(){
  const {active,busy}=get();
  if(active && busy){set({busy:undefined});void request(active,{action:'cancel',id:busy}).catch(()=>{});}
}
export function stopAssist(){
  const s=get().active;
  cancelQuestion();set({},true);
  if(s?.session.current())void s.session.stop().catch(()=>{});
}
export async function beginAssist(t:Target,scope:ScreenScope){
  await loadDevicePrefs();
  if(!permitted(t))throw Error('Screen access is off for this agent.');
  if(!await authorizeAI())throw Error(AI_OFF_ERROR);
  const {route}=await request(t,{action:'route',id:id()});
  const session=await screenCapture.start({trigger:'tap',owner:{host:t.host,chat:t.chatId},scope,framesPerSecond:2,maxEdge:960});
  if(!session)return;
  if(!permitted(t)){await session.stop();return;}
  const active={...t,session,route,history:[]};
  set({active},true);
  session.onReturned(({marked,candidates})=>{
    if(get().active===active){cancelQuestion();set({still:(marked??candidates[0])?.id,reply:undefined});}
  });
}
export async function visualTurn(s:Session,question:string,voice=false){
  cancelQuestion();
  const key=id();
  const still=voice?undefined:get().still;
  const valid=()=>get().active===s && s.session.current() && get().busy===key && screenCapture.view().status==='live' && !screenCapture.view().blocked && permitted(s);
  set({busy:key,reply:undefined});
  try{
    for(let attempt=0;attempt<2;attempt++){
      const frame=still?await s.session.still(still):await s.session.frame({image:true,maxAgeMs:2200});
      if(!valid() || !frame?.jpeg || frame.source==='transition' || frame.generation!==s.session.generation)throw Error('I can’t see that view. Show it again or select a different view.');
      const result=await request(s,{action:'ask',id:key,question,route:s.route,jpeg:frame.jpeg,held:!!still,context:s.history.join('\n').slice(-3300)});
      if(!valid() || result.route!==s.route || !result.answer)throw Error('Screen help stopped.');
      if(!still && s.session.changedSince(frame)!==false)continue;
      s.history.push(`You: ${question.slice(0,500)}\nAgent: ${result.answer.slice(0,700)}`);
      if(s.history.length>3)s.history.splice(1,1);
      set({reply:result.answer});
      return result.answer;
    }
    throw Error('The view changed. Pause on the step you want help with.');
  } finally {if(get().busy===key)set({busy:undefined});}
}
onWithdrawal(stopAssist);
useDevicePrefs.subscribe(()=>{const s=get().active;if(s&&!permitted(s))stopAssist();});
screenCapture.subscribe(view=>{
  const s=get().active;
  if(!s)return;
  if(!s.session.current()||s.session.generation!==view.generation)stopAssist();
  else if(view.blocked||view.status==='paused'){
    cancelQuestion();s.history.length=0;set({still:undefined,reply:undefined});
  }
});
