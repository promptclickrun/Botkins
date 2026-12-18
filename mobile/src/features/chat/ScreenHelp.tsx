import {useEffect,useState} from 'react';
import {Alert,Platform,ScrollView,View,Image} from 'react-native';
import {Button,T} from '@/ui';
import {screenCapture} from '@/state/screenCapture';
import {activeFor,beginAssist,useAssist,stopAssist,cancelQuestion} from '@/state/assist';
import {showToast} from '@/state/store';

export function ScreenHelp({host,chatId,botId}:{host:string;chatId:string;botId:string}){
  const [available,ready]=useState(false);
  const [preview,show]=useState('');
  const {active,busy,reply,still}=useAssist();
  const current=activeFor(host,chatId,botId);
  useEffect(()=>{if(Platform.OS==='ios')void screenCapture.capabilities().then(c=>ready(c.supported));},[]);
  useEffect(()=>{
    let disposed=false;
    show('');
    if(current&&still)void current.session.still(still).then(f=>{if(!disposed&&f?.jpeg)show(f.jpeg);}).catch(()=>{});
    return ()=>{disposed=true;};
  },[current,still]);
  if(!available || (active&&!current))return null;
  const share=(scope:'app'|'display')=>void beginAssist({host,chatId,botId},scope).catch(e=>showToast(e?.message||'Screen help unavailable.','error'));
  if(!current)return <Button size="sm" variant="secondary" title="Ask about my screen" onPress={()=>Alert.alert('Share with your agent?', 'Ask by typing or talking. Other apps and notifications can be visible when you share the display. View only. No audio or replay recording.',[
    {text:'Cancel',style:'cancel'},{text:'Botkins only',onPress:()=>share('app')},{text:'Entire display',onPress:()=>share('display')}
  ])}/>;
  return <View style={{paddingHorizontal:12,gap:5}}>
    <T variant="caption">{still?'Selected still · not live':'Screen questions · type or talk'} · {current.route}</T>
    {!!preview&&<Image accessibilityLabel="View selected for your typed question" source={{uri:`data:image/jpeg;base64,${preview}`}} style={{width:84,height:74}} resizeMode="contain"/>}
    {busy?<T variant="footnote">Checking the view…</T>:reply?<ScrollView style={{maxHeight:122}}><T variant="body">{reply}</T></ScrollView>:null}
    <View style={{flexDirection:'row',gap:8,flexWrap:'wrap'}}>
      <Button variant="secondary" size="sm" title={still?'Use live view':'Freeze view'} onPress={()=>{cancelQuestion();if(still)useAssist.setState({still:undefined});else void current.session.hold().then(f=>{if(f&&useAssist.getState().active===current)useAssist.setState({still:f.id});}).catch(()=>{});}}/>
      <Button variant="secondary" size="sm" title="End help" onPress={stopAssist}/>
    </View>
  </View>;
}
