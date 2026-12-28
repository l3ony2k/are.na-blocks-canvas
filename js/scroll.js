// From lok-design-system (kit/scroll.js), unchanged. js/head.js loads it only where scrollbars take up room.
// Scrollbars. Load in <head>. Overlay scrollbars from the system are never touched. Only classic ones, which take
// up room (Windows, many Linux desktops), are hidden and replaced by drawn overlay bars; scrolling itself stays native.
// A Mac set to "always show" keeps its own: that is the person's choice. <html data-scrollbars="draw|native"> overrides.
(()=>{
const root=document.documentElement,live=new Map(),SIZE=10,MIN=24;
const SKIP='.lok-tabs,.lok-tools,.lok-scroll-x,.lok-slides,[data-scroll=none]';      // strips that hide their bar on purpose
let on=false;
function decide(){
  const want=root.dataset.scrollbars;let v=want==='draw';
  if(!want&&CSS.supports('scrollbar-width','none')&&!/^Mac|^iP/.test(navigator.platform)&&!matchMedia('(forced-colors:active)').matches){
    const p=document.createElement('div');p.style.cssText='position:absolute;top:-99px;width:50px;height:50px;overflow:scroll;scrollbar-width:auto!important';
    root.append(p);v=p.offsetWidth>p.clientWidth;p.remove()}
  if(v!==on){on=v;root.classList.toggle('lok-draw',on);if(!on)for(const s of [...live.keys()])drop(s)}
}
const isRoot=e=>e===document.scrollingElement;
function axes(e){
  if(e.matches('input,select')||e.closest('lok-scrollbar')||e.matches(SKIP))return null;
  const c=getComputedStyle(e),ok=o=>isRoot(e)?o!=='hidden'&&o!=='clip':o==='auto'||o==='scroll';
  const y=ok(c.overflowY)&&e.scrollHeight>e.clientHeight+1,x=ok(c.overflowX)&&e.scrollWidth>e.clientWidth+1;
  return x||y?{x,y}:null}
// The box the bars sit in, less anything stuck to its top (fixed bars, sticky heads)
function box(e){
  if(isRoot(e)){let t=0,b=innerHeight;for(const f of document.querySelectorAll('.lok-bar-fixed')){const r=f.getBoundingClientRect();if(r.height)f.matches('.lok-bar-foot')?b=Math.min(b,r.top):t=Math.max(t,r.bottom)}return{l:0,t,r:innerWidth,b,clip:null}}
  const q=e.getBoundingClientRect(),l=q.left+e.clientLeft,t0=q.top+e.clientTop,r=l+e.clientWidth,b=t0+e.clientHeight;
  const head=e.querySelector(':scope>table>thead'),t=t0+(head?head.offsetHeight:0),clip={l,t,r,b};
  for(let p=e.parentElement;p&&!isRoot(p);p=p.parentElement){if(p.matches('dialog,[popover]')&&getComputedStyle(p).position==='fixed'&&p!==e){const z=p.getBoundingClientRect();clip.t=Math.max(clip.t,z.top);clip.b=Math.min(clip.b,z.bottom);break}
    if(getComputedStyle(p).overflow!=='visible'){const z=p.getBoundingClientRect();clip.l=Math.max(clip.l,z.left);clip.t=Math.max(clip.t,z.top);clip.r=Math.min(clip.r,z.right);clip.b=Math.min(clip.b,z.bottom)}}
  return{l,t,r,b,clip}}
function make(e,axis){
  const b=document.createElement('lok-scrollbar'),i=document.createElement('i');b.ariaHidden='true';b.dataset.axis=axis;b.append(i);
  // Inside a dialog or popover the bars must live there too, or they would sit under it.
  (e.closest('dialog[open],[popover]:popover-open')||document.body).append(b);
  let f=e;while(f&&getComputedStyle(f).position!=='fixed')f=f.parentElement;b.style.zIndex=isRoot(e)||f?999:9;
  const y=axis==='y',pos=v=>y?v.clientY:v.clientX;
  b.addEventListener('pointerdown',v=>{if(v.button)return;v.preventDefault();v.stopPropagation();const s=live.get(e);
    const t=i.getBoundingClientRect(),a=y?t.top:t.left,n=y?t.height:t.width,view=y?e.clientHeight:e.clientWidth,all=y?e.scrollHeight:e.scrollWidth,len=y?b.offsetHeight:b.offsetWidth;
    if(v.target!==i)return e.scrollBy({[y?'top':'left']:(pos(v)<a?-1:1)*view*.9,behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});
    const from=pos(v),at=y?e.scrollTop:e.scrollLeft;s.held=true;b.classList.add('is-held');b.setPointerCapture(v.pointerId);
    const move=m=>e.scrollTo({[y?'top':'left']:at+(pos(m)-from)*(all-view)/(len-n),behavior:'instant'}),end=()=>{s.held=false;b.classList.remove('is-held');b.removeEventListener('pointermove',move);wake(e)};
    b.addEventListener('pointermove',move);b.addEventListener('lostpointercapture',end,{once:true})});
  b.addEventListener('wheel',v=>{v.preventDefault();const k=v.deltaMode===1?16:1;e.scrollBy({left:v.deltaX*k,top:v.deltaY*k,behavior:'instant'})},{passive:false});
  b.owner=e;return b}
function draw(e){
  const s=live.get(e);if(!s)return;const a=e.isConnected&&axes(e);if(!a)return drop(e);const q=box(e);
  for(const k of ['x','y']){
    if(!a[k]){s[k]?.remove();s[k]=null;continue}
    const y=k==='y',b=s[k]||=make(e,k),cut=a.x&&a.y?SIZE:0,len=(y?q.b-q.t:q.r-q.l)-cut,view=y?e.clientHeight:e.clientWidth,all=y?e.scrollHeight:e.scrollWidth;
    const n=Math.max(MIN,Math.round(len*view/all)),at=(y?e.scrollTop:getComputedStyle(e).direction==='rtl'?all-view+e.scrollLeft:e.scrollLeft)/(all-view)*(len-n),left=y&&!isRoot(e)&&getComputedStyle(e).direction==='rtl',L=y?(left?q.l:q.r-SIZE):q.l,T=y?q.t:q.b-SIZE,W=y?SIZE:len,H=y?len:SIZE;
    b.hidden=len<MIN*1.5;b.classList.toggle('is-left',left);Object.assign(b.style,{left:L+'px',top:T+'px',width:W+'px',height:H+'px'});
    // A transform or filter on an ancestor shifts "fixed"; measure and correct.
    const r=b.getBoundingClientRect();if(Math.abs(r.left-L)>.5||Math.abs(r.top-T)>.5){b.style.left=2*L-r.left+'px';b.style.top=2*T-r.top+'px'}
    if(q.clip){const c=q.clip;b.style.clipPath=`inset(${Math.max(0,c.t-T)}px ${Math.max(0,L+W-c.r)}px ${Math.max(0,T+H-c.b)}px ${Math.max(0,c.l-L)}px)`}
    b.firstChild.style.cssText=y?`height:${n}px;transform:translateY(${at}px)`:`width:${n}px;transform:translateX(${at}px)`}}
function drop(e){const s=live.get(e);if(s){clearTimeout(s.t);s.x?.remove();s.y?.remove();live.delete(e)}}
function wake(e){
  let s=live.get(e);if(!s){if(!axes(e))return;live.set(e,s={})}
  clearTimeout(s.t);for(const b of [s.x,s.y])b?.classList.remove('is-out');queue();
  s.t=setTimeout(function idle(){if(s.held||s.x?.matches(':hover')||s.y?.matches(':hover'))return s.t=setTimeout(idle,400);
    for(const b of [s.x,s.y])b?.classList.add('is-out');s.t=setTimeout(drop,250,e)},900)}
let q=0;const queue=()=>q||=requestAnimationFrame(()=>{q=0;for(const e of [...live.keys()])draw(e)});
addEventListener('scroll',v=>{if(on)wake(v.target===document?document.scrollingElement:v.target)},{capture:true,passive:true});
let last,near=[];
addEventListener('pointermove',v=>{if(!on||v.pointerType!=='mouse')return;
  if(v.target!==last){last=v.target;near=[];const o=last.closest?.('lok-scrollbar')?.owner;if(o)near=[o];else{let x=false,y=false;for(let e=last;e?.matches;e=e.parentElement){const a=axes(e);if(a&&(a.x&&!x||a.y&&!y)){near.push(e);x||=a.x;y||=a.y}}}}
  near.forEach(wake)},{passive:true});
addEventListener('resize',()=>on&&queue());
new MutationObserver(decide).observe(root,{attributeFilter:['data-scrollbars']});
addEventListener('focus',decide);                          // the setting can change while the page is open
decide();
})();
