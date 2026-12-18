import {useState} from 'react';
import {Alert,Platform} from 'react-native';
import {Group,Row,Label,Segmented} from '@/ui';
import {usePart,useHostCapability} from '@/state/hooks';
import {useApp} from '@/state/store';
import {parseScopedId,unscopeId} from '@/state/unified';
import {type Limit,setAgentLimit,useDevicePrefs} from '@/state/devicePrefs';
import {SOURCE_NAMES,SOURCES,levelsOf} from '@/device/tools';
import {withdrawAI} from '@/state/aiChoice';

export function AgentLimits(){
  const bots=usePart('bots')??[];
  const host=useApp(s=>s.unified ? s.settingsHostId || s.pairing?.serverId : s.pairing?.serverId);
  const supported=useHostCapability('device-policy-v1',host);
  const [agent,setAgent]=useState('*');
  const [open,setOpen]=useState(false);
  const limits=useDevicePrefs(s=>s.limits)??[];
  const sources=useDevicePrefs(s=>s.sources);
  const available=bots.filter(b=>!b.hidden && (parseScopedId(b.id)?.hostId??host)===host);
  const name=available.find(b=>unscopeId(b.id)===agent)?.name;
  if(!host)return null;
  const rules:Limit['source'][]=SOURCES.filter(s=>sources[s]);
  if(Platform.OS==='ios')rules.push('screen');
  return <><Label>Privacy</Label><Group>
    {supported && <Row title="Agent limits" subtitle={open?'Choose an agent. Limits can only narrow phone permissions.':'Set a stricter rule for this computer'} onPress={()=>setOpen(v=>!v)}/>}
    {open && supported && <>
      <Row title="All agents" subtitle={agent==='*'?'Selected':undefined} onPress={()=>setAgent('*')}/>
      {available.map(b=><Row key={b.id} title={b.name} subtitle={agent===unscopeId(b.id)?'Selected':undefined} onPress={()=>setAgent(unscopeId(b.id))}/>)}
      {rules.map(source=>{
        const current=limits.find(l=>l.host===host && l.agent===agent && l.source===source)?.choice;
        const options=[{value:'inherit',label:'Default'},{value:'off',label:'Off'},{value:'ask',label:source==='screen'?'Each session':'Ask each time'}];
        if(source!=='screen' && sources[source]==='interact' && levelsOf(source).includes('read'))options.push({value:'read',label:'Read'});
        return <Group key={source}><Row title={source==='screen'?'Screen assistance':SOURCE_NAMES[source]} subtitle={`${name??'All agents'} · ${source==='screen'?'Always asks before sharing':sources[source]==='read'?'Read only':'Read and interact'}`}/>
          <Segmented options={options} value={current??'inherit'} onChange={v=>void setAgentLimit(host,agent,source,v==='inherit'?undefined:v as Limit['choice']).catch(()=>Alert.alert('Could not save that rule.'))}/></Group>;
      })}
    </>}
    {Platform.OS==='ios' && <Row title="Withdraw AI sharing permission" subtitle="End live access and ask again next time" onPress={()=>void withdrawAI().then(()=>Alert.alert('Permission withdrawn'),()=>Alert.alert('Unable to save this change.'))}/>}
  </Group></>;
}
