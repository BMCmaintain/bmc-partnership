const root='https://procontract.due-north.com', portal='e0cc5631-4690-e511-80fb-000c29c9ba21';
const ent={amp:'&',quot:'"',apos:"'",lt:'<',gt:'>',nbsp:' ',ndash:'–',mdash:'—',pound:'£'};
const decode=(s='')=>s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi,(m,k)=>{if(k[0]!=='#')return ent[k.toLowerCase()]??m;const n=k[1].toLowerCase()==='x'?parseInt(k.slice(2),16):Number(k.slice(1));return n>0&&n<=0x10ffff?String.fromCodePoint(n):m});
const plain=(s='')=>decode(s.replace(/<[^>]*>/g,' ')).replace(/\s+/g,' ').trim();
const attr=(s,key)=>decode(s.match(new RegExp('(?:^|\\s)'+key+'="([^"]*)"','i'))?.[1]);
const tz=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',timeZoneName:'longOffset'});
function date(s,end=false){
 const m=s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);if(!m)return '';
 const [,d,mo,y,h=end?'23':'00',mi=end?'59':'00',sec='00']=m;
 const time=y+'-'+mo.padStart(2,'0')+'-'+d.padStart(2,'0')+'T'+h.padStart(2,'0')+':'+mi+':'+sec;
 const guess=new Date(time+'Z');if(!Number.isFinite(+guess))return '';
 return new Date(time+(tz.formatToParts(guess).find(x=>x.type==='timeZoneName')?.value.slice(3)||'Z')).toISOString();
}
function parseGrid(html){
 const table=html.match(/<table\b[^>]*\bid="opportunitiesGrid"[^>]*>[\s\S]*?<\/table>/i)?.[0];
 if(!table)throw Error('The Chest public opportunities grid was not returned');
 return [...table.matchAll(/<tr\b[^>]*\bclass="gridrow(?:_alternate)?"[^>]*>([\s\S]*?)<\/tr>/gi)].map(m=>{
  const c=[...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(n=>n[1]);const a=c[0]?.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
  if(c.length<5||!a)return null;const u=new URL(attr(a[1],'href'),root);
  if(u.origin!==root||!/^\/Advert\/?$/i.test(u.pathname)||u.searchParams.get('p')!==portal||!/^[\da-f-]{36}$/i.test(u.searchParams.get('advertId')||''))return null;
  return {id:attr(a[1],'title')||u.searchParams.get('advertId'),title:plain(a[2]),buyer:plain(c[1]),published:date(plain(c[2])),deadline:date(plain(c[3]),true),value:Number(plain(c[4]).match(/^£?([\d,.]+)$/)?.[1]?.replaceAll(',',''))||0,url:u.href};
 }).filter(Boolean);
}
const trade=/building|fabric|refurb|roof|gutter|electri|plumb|heating|boiler|mechanical|maintenance|repair|installation|fire|compliance|grounds|landscap|glazing|joiner|carpentr|floor|decorat|drain|asbestos|legionella|water (?:hygiene|treat)|remedial|construction|paving|capital works|facilit(?:y|ies)|estate|minor works|painting|doors?|brick|ventilation|air conditioning|hard fm|m&e|mep/i;
const excluded=/\b(?:pre[- ]?market engagement|soft[- ]market testing|market engagement|market sounding|supplier engagement|meet the buyer|prior information notice|procurement pipeline|planned procurement|intention to tender|invitation only|invite only|further competition|restricted to (?:existing|appointed|framework|invited)|contract award|awarded contract|call[- ]?off (?:from|under))\b/i;
const nw=/\b(?:north[ -]west(?: england)?|greater manchester|merseyside|cheshire|lancashire|cumbria|blackburn|blackpool|bolton|bury|manchester|oldham|rochdale|salford|stockport|tameside|trafford|wigan|halton|knowsley|liverpool|sefton|st\.?\s*helens|wirral|warrington|cumberland|westmorland|furness|preston|lancaster|burnley|rossendale|ribble|pendle|hyndburn|wyre|fylde|chorley|copeland|allerdale|carlisle|eden|barrow)\b/i;
function detail(row,html,now){
 const window=html.match(/id="expression-of-interest-window"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
 const times=plain(window).match(/^From (\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}(?::\d{2})?) to (\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}(?::\d{2})?)$/i);
 const published=date(times?.[1]||''),deadline=date(times?.[2]||'');
 if(!published||!deadline||Date.parse(published)>now||Date.parse(deadline)<=now)return null;
 if(!/Login and register interest in this opportunity/i.test(html))return null;
 const description=plain(html.match(/class="show-more__content js-readmore-content"[^>]*>([\s\S]*?)<\/div>\s*<p\s+class="show-more__btn/i)?.[1]);
 const vals=label=>html.match(new RegExp('>\\s*'+label+'\\s*<\\/div>\\s*<div\\b[^>]*>([\\s\\S]*?)<\\/div>\\s*<\\/div>\\s*(?=<div\\b|<\\/div>)','i'))?.[1].split(/<\/div>/i).map(plain).filter(Boolean)||[];
 const regions=vals('Region\\(s\\) of supply');
 if(excluded.test(row.title+' '+description)||!nw.test(regions.length?regions.join(' '):row.buyer))return null;
 return {...row,description:description.slice(0,5000),location:regions.join(', ')||'North West England',currency:'GBP',published,deadline,classifications:vals('Categories')};
}
async function batches(xs,fn){const out=[];for(let i=0;i<xs.length;i+=4)out.push(...await Promise.allSettled(xs.slice(i,i+4).map(fn)));return out;}
export async function collectChest({fetchText,maxDate,now=Date.now()}){
 const html=await fetchText(root+'/Opportunities/Index?resetFilter=True&applyFilter=True&p='+portal+'&v=1'),rows=parseGrid(html);
 const links=[...html.matchAll(/<a\b[^>]*class="pager"[^>]*href="([^"]+)"[^>]*>/gi)].map(m=>new URL(decode(m[1]),root)).filter(u=>u.origin===root&&u.pathname.toLowerCase()==='/opportunities/index'&&u.searchParams.get('p')===portal);
 const last=Math.max(1,...links.map(u=>Number(u.searchParams.get('Page'))||1));
 const pages=Array.from({length:Math.min(last,25)-1},(_,i)=>{const u=new URL(links[0]);u.searchParams.set('Page',String(i+2));return u.href});
 const pageResults=await batches(pages,async u=>parseGrid(await fetchText(u)));
 rows.push(...pageResults.filter(r=>r.status==='fulfilled').flatMap(r=>r.value));
 const candidates=[...new Map(rows.map(r=>[r.id,r])).values()].filter(r=>r.published&&r.deadline&&Date.parse(r.deadline)>now&&(!maxDate||Date.parse(r.deadline)<=Number(maxDate)+86400000)&&trade.test(r.title)&&!excluded.test(r.title));
 const details=await batches(candidates.slice(0,55),async r=>detail(r,await fetchText(r.url),Number(now)));
 const out=details.filter(r=>r.status==='fulfilled'&&r.value).map(r=>r.value);
 const errors=[...pageResults,...details].filter(r=>r.status==='rejected').length;
 if(errors||last>25||candidates.length>55)out.partialReason='Some pages or notices could not be checked ('+errors+' request errors)';
 return out;
}
