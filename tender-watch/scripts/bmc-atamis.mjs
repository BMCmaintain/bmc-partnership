export function isAtamisRelease(release) {
  const tender = release?.tender;
  if (!tender) return false;
  const procurement = [tender.title, tender.procurementMethodDetails, tender.procurementMethodRationale].join(' ');
  if (tender.status && tender.status !== 'active') return false;
  if (tender.procurementMethod === 'limited' || /\b(?:restricted|further competition|mini[\s-]*competition|direct award|market engagement|market sounding|prior information|preliminary engagement)\b/i.test(procurement)) return false;
  const matchesPublicUrl = /https?:\/\/(?:health-family\.(?:force\.com|my\.site\.com)|atamis-1928\.(?:my\.salesforce-sites\.com|my\.site\.com)|health-family-portal\.atamis\.co\.uk)(?=[\/?#"'\\\s])/i;
  if (!matchesPublicUrl.test(JSON.stringify(tender))) return false;
  const procurementLocations = [tender, ...(tender.lots || [])]
    .flatMap(x => [...(x.items || []), ...([x.deliveryAddresses, x.deliveryLocations].flat().filter(Boolean))])
    .flatMap(x => [x, ...(x.deliveryAddresses || []), ...(x.deliveryLocations || []), x.deliveryAddress, x.deliveryLocation])
    .filter(Boolean);
  const deliveryGeo = procurementLocations.map(x => [x.region, x.locality, x.description, x.nuts, x.itl, x.geometry?.description, ...(x.gazetteer?.identifiers || [])].filter(Boolean).join(' ')).join(' ');
  const northAndMidlands = /\b(?:TL[CD][A-Z0-9]{0,3}|UKE[A-Z0-9]{0,3}|UK[CD][A-Z0-9]{0,3}|TLE[A-Z0-9]{0,3}|(?:TL|UK)F[A-Z0-9]{0,3}|(?:TL|UK)G(?:2[34]?|3[1-9]?)|(?:TL|UK)M(?:7[A-Z0-9]?|8[1-4]?)|north[ -]east england|north[ -]west england|yorkshire|east midlands|birmingham|wolverhampton|dudley|walsall|sandwell|stoke(?:-on-trent)?|stafford(?:shire)?|telford|shropshire|derby(?:shire)?|nottingham(?:shire)?|leicester(?:shire)?|lincoln(?:shire)?|rutland|newcastle(?: upon tyne)?|gateshead|durham|darlington|northumberland|teesside|tyne(?:side)?|sunderland|hartlepool|stockton|middlesbrough|redcar|carlisle|cumbria|lancashire|preston|blackpool|blackburn|burnley|greater manchester|manchester|bolton|wigan|salford|bury|stockport|oldham|rochdale|tameside|trafford|merseyside|liverpool|sefton|wirral|st helens|knowsley|cheshire|warrington|chester|crewe|macclesfield|york|leeds|wakefield|sheffield|rotherham|barnsley|doncaster|bradford|calderdale|kirklees|huddersfield|harrogate|hull|grimsby|scunthorpe|glasgow|edinburgh|falkirk|stirling|west lothian|midlothian|fife|lanarkshire)\b/i;
  const knownOutside = /\b(?:London|Surrey|Sussex|Dorset|Kent|Southampton|Hampshire|Isle of Wight|Bristol|Somerset|Devon|Cornwall|Wiltshire|Oxfordshire|Berkshire|Gloucestershire|Buckinghamshire|Worcestershire|Herefordshire|Wales|Cardiff|Newport|Swansea|northern ireland)\b/i;
  if (northAndMidlands.test(deliveryGeo)) return true;
  if (knownOutside.test(deliveryGeo)) return false;
  const rolesToMatch = new Set(['buyer','procuringEntity']);
  const scopeHint = [tender.title, release.buyer?.name, tender.procuringEntity?.name,
    ...(release.parties || []).filter(p => p.roles?.some(x => rolesToMatch.has(x))).map(p => [p.name, p.address?.region, p.address?.locality].join(' '))].join(' ');
  if (knownOutside.test(scopeHint)) return false;
  return northAndMidlands.test(scopeHint);
}
