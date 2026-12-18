import {useEffect,useState} from 'react';
import {Alert,View} from 'react-native';
import {File} from 'expo-file-system';
import {CryptoDigestAlgorithm,digestStringAsync} from 'expo-crypto';
import {NativeVideo} from '@/features/artifacts/NativeVideo';
import {Button,Segmented,T} from '@/ui';
import {screenCapture,useScreenCapture} from '@/state/screenCapture';
import {useApp,showToast} from '@/state/store';

export type ReviewedClip={uri:string;base64:string;host:string};
const draft='local-bug-replay';
export async function publicConfirmation(clip:ReviewedClip,title:string,body:string){
  const confirmedHash=await digestStringAsync(CryptoDigestAlgorithm.SHA256,JSON.stringify(['bug',title.trim(),body.trim(),clip.base64]));
  const yes=await new Promise<boolean>(done=>Alert.alert('Publish this clip on GitHub?',`Anyone can view and copy this video. Check for private details. The clip link expires in seven days.\n\n${title.trim()}`,[{text:'Cancel',style:'cancel',onPress:()=>done(false)},{text:'Publish this clip',style:'destructive',onPress:()=>done(true)}],{cancelable:true,onDismiss:()=>done(false)}));
  if(!yes||useApp.getState().pairing?.serverId!==clip.host||!new File(clip.uri).exists)return null;
  return {publish:true as const,base64:clip.base64,confirmedHash};
}
export function BugReplay({clip,select,busy}:{clip:ReviewedClip|null;select:(clip:ReviewedClip|null)=>void;busy:boolean}){
  const host=useApp(s=>s.pairing?.serverId);
  const [available,setAvailable]=useState(false);
  const state=useScreenCapture();
  const [duration,setDuration]=useState('15');
  const [saving,setSaving]=useState(false);
  useEffect(()=>{void screenCapture.capabilities().then(c=>setAvailable(c.supported && c.replay));},[]);
  const capturing=state.owner?.chat===draft && state.owner?.host===host;
  if(!available || !host || (!capturing && state.status!=='idle'))return null;
  async function record(){
    if(!host)return;
    setSaving(true);
    try{
      if(capturing){
        const session=screenCapture.session({host,chat:draft});
        if(!session)throw Error('The session ended.');
        const made=await session.exportReplay({trigger:'tap',seconds:Number(duration)});
        if(!made)return;
        const file=new File(made.uri);
        if(file.size>1800000){await screenCapture.discardReplay(made.uri);throw Error('Select a shorter clip. The upload limit is 1.8 MB.');}
        const base64=await file.base64();
        if(!session.current())return;
        await session.stop({keepExports:true});
        select({uri:made.uri,host,base64});
      }else{
        await screenCapture.start({scope:'app',owner:{host,chat:draft},trigger:'tap',replay:true,framesPerSecond:2,maxEdge:720});
      }
    }catch(e){showToast(e instanceof Error?e.message:'Recording unavailable.','error');}finally{setSaving(false);}
  }
  return <View style={{gap:8}}>
    <T variant="subhead" weight="600">Report what just happened</T>
    {clip?<>
      <NativeVideo id={clip.uri} name="Screen replay" uri={clip.uri} inline autoPlay={false} style={{height:190}}/>
      <T variant="footnote">Local preview only. Remove private information before sharing. Device and analytics IDs won’t be included with a video.</T>
      <Button variant="secondary" title="Remove clip" disabled={busy} onPress={()=>select(null)}/>
    </>:<>
      <T variant="footnote">{capturing?'Reproduce the bug, then come back here. Choose how much to keep.':'Record only Botkins. Keep up to the last 15 seconds on this phone. Nothing is uploaded until you choose to publish.'}</T>
      {capturing&&<Segmented options={['3','7','15'].map(value=>({value,label:`${value}s`}))} value={duration} onChange={setDuration}/>}
      <Button variant="secondary" title={capturing?'Review the last '+duration+' seconds':'Start recording'} disabled={busy||saving||(capturing&&state.replay!=='buffering')} onPress={()=>void record()}/>
    </>}
  </View>;
}

export function useLocalClip(){
  const [clip,select]=useState<ReviewedClip|null>(null);
  useEffect(()=>{
    if(!clip)return;
    const expiry=setTimeout(()=>select(null),5*60_000);
    const off=useApp.subscribe(state=>{if(state.pairing?.serverId!==clip.host)select(null);});
    return ()=>{clearTimeout(expiry);off();void screenCapture.discardReplay(clip.uri).catch(()=>{});};
  },[clip]);
  return {clip,select};
}
