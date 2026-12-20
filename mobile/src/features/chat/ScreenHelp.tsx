import {useEffect,useState} from 'react';
import {Alert,Platform,ScrollView,View,Image} from 'react-native';
import {Button,T} from '@/ui';
import {screenCapture, type ScreenCapabilities} from '@/state/screenCapture';
import {activeFor,beginAssist,useAssist,stopAssist,cancelQuestion} from '@/state/assist';
import {showToast} from '@/state/store';

type Target = { host: string; chatId: string; botId: string };

/** Share one entry action between the attachment picker and the large voice dock. */
export function useScreenAction(target: Target | undefined) {
  const [available, ready] = useState<ScreenCapabilities>();
  const active = useAssist(s => s.active);
  const eligible = !!target && Platform.OS === 'ios';
  useEffect(() => {
    let disposed = false;
    if (eligible) void screenCapture.capabilities().then(c => {
      if (!disposed) ready(c.supported && c.picker && (c.inApp || c.fullDisplay) ? c : undefined);
    }).catch(() => { if (!disposed) ready(undefined); });
    return () => { disposed = true; };
  }, [eligible]);
  if (!target || !eligible) return undefined;
  const matching = () => activeFor(target.host, target.chatId, target.botId);
  // A running share can make the system picker unavailable. Never hide Stop for that reason.
  if (active) return matching() ? { sharing: true, onPress() { if (matching() === active) stopAssist(); } } : undefined;
  if (!available) return undefined;
  const start = (scope: 'app' | 'display') => {
    void beginAssist(target, scope).catch(error => showToast(error?.message || 'Screen sharing is unavailable.', 'error'));
  };
  return {
    sharing: false,
    onPress() {
      if (useAssist.getState().active) return;
      Alert.alert('Share with your agent?', 'Ask by typing or talking. Sharing the entire display can show other apps and notifications. Screen sharing is view only. It does not record audio or a replay.', [
        { text: 'Cancel', style: 'cancel' },
        ...(available.inApp ? [{ text: 'Botkins only', onPress: () => start('app') }] : []),
        ...(available.fullDisplay ? [{ text: 'Entire display', onPress: () => start('display') }] : []),
      ]);
    },
  };
}

export function ScreenHelp({host,chatId,botId}: Target){
  const [preview,show]=useState('');
  const {busy,reply,still}=useAssist();
  const current=activeFor(host,chatId,botId);
  useEffect(()=>{
    let disposed=false;
    show('');
    if(current&&still)void current.session.still(still).then(f=>{if(!disposed&&f?.jpeg)show(f.jpeg);}).catch(()=>{});
    return ()=>{disposed=true;};
  },[current,still]);
  if(!current)return null;
  return <View style={{paddingHorizontal:12,gap:5}}>
    <T variant="caption">{still?'Selected still · not live':'Screen questions · type or talk'} · {current.route}</T>
    {!!preview&&<Image accessibilityLabel="View selected for your typed question" source={{uri:`data:image/jpeg;base64,${preview}`}} style={{width:84,height:74}} resizeMode="contain"/>}
    {busy?<T variant="footnote">Checking the view…</T>:reply?<ScrollView style={{maxHeight:122}}><T variant="body">{reply}</T></ScrollView>:null}
    <View style={{flexDirection:'row',gap:8,flexWrap:'wrap'}}>
      <Button variant="secondary" size="sm" title={still?'Use live view':'Freeze view'} onPress={()=>{cancelQuestion();if(still)useAssist.setState({still:undefined});else void current.session.hold().then(f=>{if(f&&useAssist.getState().active===current)useAssist.setState({still:f.id});}).catch(()=>{});}}/>
    </View>
  </View>;
}
