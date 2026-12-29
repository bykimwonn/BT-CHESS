import { useEffect, useState } from 'react';
import { Icon } from './Icon';

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export function InstallAppButton() {
  const [promptEvent,setPromptEvent]=useState<InstallPromptEvent|null>(null);
  const [help,setHelp]=useState(false);
  const [installed,setInstalled]=useState(false);
  const [ios,setIos]=useState(false);
  useEffect(()=>{
    const standalone=Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches)||(navigator as Navigator & {standalone?:boolean}).standalone===true;
    setInstalled(standalone);
    setIos(/iphone|ipad|ipod/i.test(navigator.userAgent));
    const onPrompt=(event:Event)=>{event.preventDefault();setPromptEvent(event as InstallPromptEvent);};
    const onInstalled=()=>{setInstalled(true);setPromptEvent(null);};
    window.addEventListener('beforeinstallprompt',onPrompt);
    window.addEventListener('appinstalled',onInstalled);
    return ()=>{window.removeEventListener('beforeinstallprompt',onPrompt);window.removeEventListener('appinstalled',onInstalled);};
  },[]);
  if(installed)return null;
  const install=async()=>{
    if(promptEvent){await promptEvent.prompt();const choice=await promptEvent.userChoice;if(choice.outcome==='accepted')setInstalled(true);setPromptEvent(null);return;}
    setHelp(true);
  };
  return <>
    <button className="btn btn-sm install-app-button" type="button" onClick={()=>void install()} aria-label="Install UniChess app" title="Install UniChess app"><Icon name="download" size={16} /><span className="btn-label">Install app</span></button>
    {help&&<div className="modal-backdrop" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget)setHelp(false);}}><section className="modal card" role="dialog" aria-modal="true" aria-labelledby="install-help-title"><h2 id="install-help-title">Install UniChess</h2>{ios?<p className="small soft">In Safari, tap the Share button, then choose <strong>Add to Home Screen</strong> and confirm. The app opens from your home screen in its own window.</p>:<p className="small soft">Use your browser menu and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>. The option appears when your browser supports installing this site.</p>}<button className="btn btn-primary" onClick={()=>setHelp(false)}>Got it</button></section></div>}
  </>;
}
