import {useEffect,useState} from 'react';
import {Alert,Platform} from 'react-native';
import {Group,Row,Label,Segmented} from '@/ui';
import {usePart,useHostCapability} from '@/state/hooks';
import {useApp} from '@/state/store';
import {parseScopedId,unscopeId} from '@/state/unified';
import {type Limit,setAgentLimit,useDevicePrefs} from '@/state/devicePrefs';
import {SOURCE_NAMES,SOURCES,levelsOf} from '@/device/tools';
import {appChoice,enableAI,withdrawAI} from '@/state/aiChoice';

function SharingChoice(){
  const [off,setOff]=useState(false);
  useEffect(()=>{void appChoice().then(value=>setOff(value!=='allow')).catch(()=>setOff(true));},[]);
  async function change(){
    try {
      if(off) setOff(!await enableAI());
      else {await withdrawAI();setOff(true);}
    } catch { Alert.alert('Unable to save this change.'); }
  }
  return <Row title={off?'Allow AI sharing':'Withdraw AI sharing permission'} subtitle={off?'Off for all models on this iPhone':'End live access and turn off AI sharing on this iPhone'} onPress={()=>void change()}/>;
}

export function AgentLimits({ appleHome = false, homeV2 = false, reminders = false }: { appleHome?: boolean; homeV2?: boolean; reminders?: boolean }){
  const bots=usePart('bots')??[];
  const primary=useApp(s=>s.pairing?.serverId);
  const host=useApp(s=>s.unified ? s.settingsHostId || s.pairing?.serverId : s.pairing?.serverId);
  const supported=useHostCapability('device-policy-v1',host);
  const [selection,select]=useState<{host:string;agent:string}>();
  const [open,setOpen]=useState(false);
  const limits=useDevicePrefs(s=>s.limits)??[];
  const sources=useDevicePrefs(s=>s.sources);
  const shareHome=useDevicePrefs(s=>s.homekitV2) && homeV2;
  const available=bots.filter(b=>!b.hidden && (parseScopedId(b.id)?.hostId??primary)===host);
  if(!host)return null;
  const selected=selection?.host===host ? available.find(b=>unscopeId(b.id)===selection.agent) : undefined;
  const agent=selected ? unscopeId(selected.id) : '*';
  const name=selected?.name;
  const setAgent=(id:string)=>select({host,agent:id});
  const rules:Limit['source'][]=SOURCES.filter(s=>sources[s] && (s!=='homekit' || appleHome) && (s!=='reminders' || reminders));
  if(Platform.OS==='ios')rules.push('screen');
  return <><Label>Privacy</Label><Group>
    {supported && <Row title="Agent limits" subtitle={open?'Choose an agent. Limits can only narrow phone permissions.':'Set a stricter rule for this computer'} onPress={()=>setOpen(v=>!v)}/>}
    {open && supported && <>
      <Row title="All agents" subtitle={agent==='*'?'Selected':undefined} onPress={()=>setAgent('*')}/>
      {available.map(b=><Row key={b.id} title={b.name} subtitle={agent===unscopeId(b.id)?'Selected':undefined} onPress={()=>setAgent(unscopeId(b.id))}/>)}
      {rules.map(source=>{
        const current=limits.find(l=>l.host===host && l.agent===agent && l.source===source)?.choice;
        const options=[{value:'inherit',label:'Default'},{value:'off',label:'Off'},{value:'ask',label:source==='screen'?'Each session':source==='homekit'?'Ask':'Ask each time'}];
        const legacyHome=source==='homekit' && !shareHome;
        if(source!=='screen' && !legacyHome && (sources[source]==='interact' || current==='read') && levelsOf(source).includes('read')) options.push({value:'read',label:'Read'});
        const level=source==='screen'?'Always asks before sharing':legacyHome?(sources.homekit==='interact'?'Control by name':'Off on this computer'):sources[source]==='read'?'Read only':'Read and interact';
        return <Group key={source}><Row title={source==='screen'?'Screen assistance':SOURCE_NAMES[source]} subtitle={`${name??'All agents'} · ${level}`}/>
          <Segmented wrapLabels options={options} value={legacyHome && current==='read'?'off':current??'inherit'} onChange={v=>void setAgentLimit(host,agent,source,v==='inherit'?undefined:v as Limit['choice']).catch(()=>Alert.alert('Could not save that rule.'))}/></Group>;
      })}
    </>}
    {Platform.OS==='ios' && <SharingChoice />}
  </Group></>;
}
