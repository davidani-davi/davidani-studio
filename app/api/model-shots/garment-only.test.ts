import fs from 'node:fs';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import sharp from 'sharp';
import presets from '@/lib/simple-contour-presets.json';
import pantsData from '@/lib/pants-references.json';
import {referencePixels,type GarmentEdit} from '@/lib/garment-only';
const mocks=vi.hoisted(()=>({upload:vi.fn(),generate:vi.fn(),ground:vi.fn()}));
vi.mock('@/lib/fal',async original=>({...await original<typeof import('@/lib/fal')>(),uploadToFal:mocks.upload,groundPhrase:mocks.ground}));
vi.mock('../generate-model/route',()=>({POST:mocks.generate}));
import {GET,POST} from './route';
let original:Buffer,generated:Buffer,edit:GarmentEdit,hosted=new Map<string,Buffer>();
function request(body:object){return new Request('https://studio.test/api/model-shots',{method:'POST',headers:{'Content-Type':'application/json','X-DDTO-TOKEN':'test'},body:JSON.stringify({garmentImageUrls:['https://erp/peacock.png'],humanModelId:'studio 98',poseId:'studio 98',view:'full',known:{category:'top'},modelId:'gpt-image-25',editMode:'garment-only',garmentEdit:edit,...body})});}
beforeEach(async()=>{
 vi.stubEnv('MODEL_SHOTS_TOKEN','test');vi.stubEnv('VERCEL','1');hosted=new Map();
 original=await sharp({create:{width:1024,height:1536,channels:4,background:'#123456'}}).png().toBuffer();
 generated=await sharp({create:{width:1024,height:1536,channels:4,background:'#fedcba'}}).png().toBuffer();
 const ref=await referencePixels(original);
 edit={version:1,referencePath:'/models/studio 98/full.png',referenceSha256:ref.sha256,width:1024,height:1536,regions:[[[.2,.3],[.8,.3],[.8,.9],[.2,.9]]],protectedRegions:[[[.25,0],[.75,0],[.75,.25],[.25,.25]]],reviewed:true,protectedHeadReviewed:true};
 mocks.upload.mockImplementation(async(blob:Blob,name:string)=>{const url='https://host/'+name;hosted.set(url,Buffer.from(await blob.arrayBuffer()));return url;});
 mocks.generate.mockImplementation(async()=>Response.json({images:[{url:'https://generated/result.png'}]}));
 mocks.ground.mockResolvedValue([]);
 vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{const u=String(input);return new Response(new Uint8Array(hosted.get(u)|| (u.startsWith('https://generated/')?generated:original)));}));
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.clearAllMocks();});
describe('protected model-shot route',()=>{
 it('uses one masked request and only returns hosted verified original-size PNG',async()=>{
  const response=await POST(request({}));expect(response.status).toBe(200);const data=await response.json();
  expect(mocks.generate).toHaveBeenCalledTimes(1);const input=await mocks.generate.mock.calls[0][0].json();
  expect(input.maskUrl).toBe('https://host/garment-edit-mask.png');expect(input.canvasImageUrl).toBe('https://host/protected-reference.png');expect(input.imageSize).toEqual({width:1024,height:1536});
  expect(input.modelId).toBe('gpt-image-25');expect(input.garmentImageUrls).toEqual(['https://erp/peacock.png']);
  expect(data.url).toBe('https://host/garment-only.png');expect(data.preservation).toMatchObject({verified:true,changedProtectedPixels:0,width:1024,height:1536});
  expect(data.preservation.protectedSourceSha256).toBe(data.preservation.protectedOutputSha256);
 });
 it('daily render cap: renders until the cap, then answers 429 without rendering (fal bill, 2026-12-01)',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2001-03-01T20:00:00Z'));
  vi.stubEnv('BLOB_READ_WRITE_TOKEN','');vi.stubEnv('FAL_DAILY_RENDER_CAP','1');
  try{
   original=fs.readFileSync('public/models/crop 100/front.png');
   const body={view:'front',editMode:'simple',humanModelId:'studio 100',poseId:'studio 100',known:{category:'top'},garmentImageUrls:['https://erp/front.png']};
   const first=await POST(request(body));const a=await first.json();
   expect(a.ok).toBe(true);expect(a.spend).toMatchObject({day:'2001-03-01',today:{renders:1},cap:1,left:0});
   const calls=mocks.generate.mock.calls.length;
   const second=await POST(request(body));expect(second.status).toBe(429);
   expect(await second.json()).toMatchObject({ok:false,capReached:true});
   expect(mocks.generate.mock.calls.length).toBe(calls);
   const meter=await GET(new Request('https://studio.test/api/model-shots?spend=1',{headers:{'X-DDTO-TOKEN':'test'}}));
   expect((await meter.json()).spend).toMatchObject({today:{renders:1},left:0});
  }finally{
   vi.useRealTimers();vi.unstubAllEnvs();
   fs.rmSync('.data/spend/2001-03-01',{recursive:true,force:true});
  }
 });
 it.each(['front','side','back','full'])('simple %s forwards matching product and available front anchor without a provider mask',async view=>{
  const file=view==='full'?'studio 100/full.png':`crop 100/${view}.png`;
  original=fs.readFileSync('public/models/'+file);
  const r=await POST(request({view,editMode:'simple',humanModelId:'studio 100',poseId:'studio 100',known:{category:'top'},garmentImageUrls:['https://erp/front.png','https://erp/back.png'],anchorImageUrl:'https://old/front.png'}));
  const data=await r.json();expect(data.ok).toBe(true);
  const payload=await mocks.generate.mock.calls[0][0].json();
  expect(decodeURIComponent(payload.canvasImageUrl)).toContain('/'+file);
  expect(payload.garmentImageUrls).toEqual([view==='back'?'https://erp/back.png':'https://erp/front.png',...(view==='front'?[]:['https://old/front.png'])]);
  expect(payload.prompt).toContain('with cuffs at the wrists');
  expect(data.anchored).toBe(view!=='front');
  expect(payload.maskUrl).toBeUndefined();expect(payload.imageSize).toEqual({width:1024,height:1536});
  expect(payload.resolution).toBe('2K');expect(payload.rawPrompt).toBe(true);
  expect(data.editMode).toBe('simple');
  {
   expect(data.preservation).toMatchObject({verified:true,changedProtectedPixels:0});
   const preset=presets[('/models/'+file) as keyof typeof presets];
   const output=await sharp(hosted.get(data.url)!).ensureAlpha().raw().toBuffer();
   const clean=await sharp(generated).ensureAlpha().raw().toBuffer();
   // Exercise the actual route: neither blending nor colour correction may
   // put the reference blouse back into the released shoulder/body area.
   expect(output.subarray(preset.garmentBoundaryY*preset.width*4).equals(clean.subarray(preset.garmentBoundaryY*preset.width*4))).toBe(true);
  }
  expect(data.faceProtection).toBe('reviewed-contour-v1');
 // The fake render is a flat colour, so the face check fails and the route renders once more: two composites per view.
 },20_000);
 it('skirts use the shared bottoms collection: bare-legged auto base, three views, skirt construction',async()=>{
  // each reference URL serves its own installed file, so the reviewed-contour hash check runs for real
  vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{const u=String(input);const path=decodeURIComponent(new URL(u).pathname);
   const local='public'+path;return new Response(new Uint8Array(hosted.get(u)||(u.startsWith('https://generated/')?generated:fs.existsSync(local)?fs.readFileSync(local):original)));}));
  const shorts=new Set(pantsData.filter(r=>r.silhouette==='shorts').map(r=>'pants-'+r.style.toLowerCase()));
  const r=await POST(request({view:'front',editMode:'simple',humanModelId:'auto',poseId:'',styleCode:'DS62164',known:{category:'skirt',styleCode:'DS62164',title:'Plaid Godet Panel Denim Midi Skirt'}}));
  const data=await r.json();expect(data.ok).toBe(true);
  const picked=String(data.assigned||'').split(' · ')[0];expect(shorts.has(picked),picked).toBe(true);
  const sent=await mocks.generate.mock.calls[0][0].json();expect(JSON.stringify(sent)).toContain('SKIRT CONSTRUCTION:');
  const house=await POST(request({view:'front',editMode:'simple',humanModelId:'studio 98',poseId:'studio 98',known:{category:'skirt'}}));
  expect(house.status).toBe(400);expect((await house.json()).error).toContain('shared bottoms collection');
  const full=await POST(request({view:'full',editMode:'simple',humanModelId:'pants-dp62024',poseId:'dp62024',known:{category:'skirt'}}));
  expect(full.status).toBe(400);expect((await full.json()).error).toMatch(/full-body photo/);
 });
 it('a bottoms full shot outlines the face of the picked full-body photo, and refuses one it cannot outline',async()=>{
  const fullReferenceUrl='https://system.davidani.com/upload/style/DP62024A_1.jpg';
  const body={view:'full',editMode:'simple',humanModelId:'pants-dp62024',poseId:'dp62024',known:{category:'pants'},fullReferenceUrl};
  const none=await POST(request(body));
  expect(none.status).toBe(400);expect((await none.json()).error).toMatch(/could not outline the face/);expect(mocks.generate).not.toHaveBeenCalled();
  const boxes:Record<string,object[]>={head:[{x:400,y:100,w:200,h:250}],face:[{x:430,y:150,w:140,h:180}],clothing:[{x:250,y:420,w:520,h:1000}]};
  mocks.ground.mockImplementation(async(_url:string,text:string)=>boxes[text]||[]);
  const r=await POST(request(body));const data=await r.json();
  expect(data.ok,data.error).toBe(true);expect(data.reference.url).toBe(fullReferenceUrl);expect(data.faceProtection).toBe('auto-draft-contour-v1');
  expect(mocks.ground.mock.calls.every(([url])=>url===fullReferenceUrl)).toBe(true);
 });
 it('Simple headless references use reviewed pass-through without a preservation claim',async()=>{
  original=fs.readFileSync('public/models/studio 103/front.jpg');
  const r=await POST(request({view:'front',editMode:'simple',humanModelId:'studio 103',poseId:'studio 103',known:{category:'pants'}}));
  const data=await r.json();expect(data.ok).toBe(true);
  expect(data.faceProtection).toBe('reviewed-no-head-v1');expect(data.preservation).toBeUndefined();
  expect(mocks.generate).toHaveBeenCalledTimes(1);
  // A 2000 × 3000 base gets the larger medium-quality render, not 1024 × 1536.
  const payload=await mocks.generate.mock.calls[0][0].json();
  expect(payload.imageSize).toEqual({width:2048,height:3072});expect(payload.resolution).toBe('2K');
 });
 it('Simple rejects changed source pixels before spending, including back views',async()=>{
  for(const view of ['front','back']){
   const r=await POST(request({view,editMode:'simple',humanModelId:'studio 100',poseId:'studio 100',known:{category:'top'}}));
   expect((await r.json()).error).toContain('reference changed');
  }
  expect(mocks.generate).not.toHaveBeenCalled();
 });
 it('pants reject the retired full-shot face lock before spending',async()=>{
  const response=await POST(request({humanModelId:'studio 103',poseId:'studio 103',known:{category:'pants'},editMode:'face-locked',garmentEdit:undefined}));
  expect(response.status).toBe(400);expect((await response.json()).error).toMatch(/retired/);
  expect(mocks.generate).not.toHaveBeenCalled();
 });
 it('face lock refuses unreviewed references and categories before generation',async()=>{
  for(const body of [{editMode:'face-locked'},{editMode:'face-locked',view:'front'},{editMode:'face-locked',known:{category:'top'}}]){
   expect((await(await POST(request(body))).json()).ok).toBe(false);
  }
  expect(mocks.generate).not.toHaveBeenCalled();
 });
 it.each([{garmentEdit:null},{garmentEdit:{reviewed:false}},{editMode:'unknown'},{engine:'nano',modelId:'nano-banana-pro'},{engine:'tryon',modelId:undefined},{humanModelId:'auto'},{view:'side'}])('fails before spending for invalid input %j',async body=>{
  const r=await POST(request(body));expect((await r.json()).ok).toBe(false);expect(mocks.generate).not.toHaveBeenCalled();
 });
 it('rejects replaced reference pixels before generation',async()=>{
  const r=await POST(request({garmentEdit:{...edit,referenceSha256:'a'.repeat(64)}}));expect((await r.json()).error).toContain('reference changed');expect(mocks.generate).not.toHaveBeenCalled();
 });
 it('withholds output if the hosted PNG was altered',async()=>{
  vi.mocked(fetch).mockImplementation(async input=>new Response(new Uint8Array(String(input)==='https://host/garment-only.png'?original:String(input).startsWith('https://generated/')?generated:original)));
  const r=await POST(request({}));expect((await r.json()).error).toContain('Hosted protected image verification failed');
 });
 it('inspects only installed references and needs authentication',async()=>{
  const get=(path:string,token='test')=>GET(new Request('https://studio.test/api/model-shots?referencePath='+encodeURIComponent(path),{headers:{'X-DDTO-TOKEN':token}}));
  expect((await get('/models/studio 98/full.png','wrong')).status).toBe(401);
  expect((await get('https://evil.test/private')).status).toBe(400);
  expect(await(await get('/models/studio 98/full.png')).json()).toMatchObject({ok:true,width:1024,height:1536,sha256:edit.referenceSha256});
 });
});
describe('Heal (re-composite an existing Simple render, no generation)',()=>{
 const body={view:'full',editMode:'simple',humanModelId:'studio 100',poseId:'studio 100',known:{category:'top'},garmentImageUrls:['https://erp/front.png']};
 const base='https://studio.test/models/studio%20100/full.png';
 let other:Buffer,history:any[];
 beforeEach(async()=>{
  vi.stubEnv('FAL_KEY','k');
  original=fs.readFileSync('public/models/studio 100/full.png');
  other=await sharp({create:{width:1024,height:1536,channels:4,background:'#33aa55'}}).png().toBuffer();
  history=[
   {request_id:'other',status_code:200,ended_at:'2026-11-02T17:02:00Z',json_input:{image_urls:[base]},json_output:{images:[{url:'https://v3.fal.media/other.png'}]}},
   {request_id:'mine',status_code:200,ended_at:'2026-11-02T17:01:00Z',json_input:{image_urls:[base]},json_output:{images:[{url:'https://v3.fal.media/mine.png'}]}},
  ];
  vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{const u=String(input);
   if(u.startsWith('https://api.fal.ai/v1/models/requests/by-endpoint'))return Response.json({items:u.includes('sunburst')?history:[],has_more:false});
   if(u==='https://v3.fal.media/mine.png')return new Response(new Uint8Array(generated));
   if(u==='https://v3.fal.media/other.png')return new Response(new Uint8Array(other));
   return new Response(new Uint8Array(hosted.get(u)||(u.startsWith('https://generated/')?generated:original)));}));
 });
 it('finds the render\'s own frame in fal history and composites it again without generating',async()=>{
  const first=await(await POST(request(body))).json();expect(first.ok).toBe(true);
  hosted.set('https://v3.fal.media/render.png',hosted.get(first.url)!);
  mocks.generate.mockClear();
  // async is ignored: Heal answers in one request instead of queuing a task.
  const r=await POST(request({...body,async:true,requestId:'heal-1',heal:{url:'https://v3.fal.media/render.png',renderedAt:'2026-11-02T17:01:30Z'}}));
  const data=await r.json();expect(r.status).toBe(200);
  expect(mocks.generate).not.toHaveBeenCalled();expect(mocks.ground).not.toHaveBeenCalled();
  expect(data.healed).toMatchObject({requestId:'mine',difference:0,from:'https://v3.fal.media/render.png'});
  expect(data.url).toBe('https://host/garment-only.png');expect(data.url).not.toContain('fal.media');
  expect(data.preservation).toMatchObject({verified:true,changedProtectedPixels:0});
  expect(data.faceProtection).toBe('reviewed-contour-v1');
 },30000); // two real composites: ~7 s on the CI runner
 it('refuses before reading anything when the render cannot be healed for free',async()=>{
  for(const extra of [{heal:{url:'https://evil.test/x.png'}},{heal:{url:'https://v3.fal.media/x.png'},humanModelId:'auto'},{heal:{url:'https://v3.fal.media/x.png'},poseId:''},{heal:{url:'https://v3.fal.media/x.png'},editMode:'garment-only'}]){
   const r=await POST(request({...body,...extra}));expect(r.status,JSON.stringify(extra)).toBe(400);
  }
  expect(mocks.generate).not.toHaveBeenCalled();
 });
 it('says so when the frame is no longer in the history',async()=>{
  history=[];hosted.set('https://v3.fal.media/render.png',generated);
  const data=await(await POST(request({...body,heal:{url:'https://v3.fal.media/render.png'}}))).json();
  expect(data.ok).toBe(false);expect(data.error).toMatch(/Render it again/);expect(mocks.generate).not.toHaveBeenCalled();
 });
});
describe('Simple face check (2026-11-03)',()=>{
 const front=()=>request({view:'front',editMode:'simple',humanModelId:'studio 100',poseId:'studio 100',known:{category:'top'},garmentImageUrls:['https://erp/front.png']});
 const retry=()=>request({view:'front',editMode:'simple',humanModelId:'studio 100',poseId:'studio 100',known:{category:'top'},garmentImageUrls:['https://erp/front.png'],retryOnFaceFail:true});
 beforeEach(()=>{original=fs.readFileSync('public/models/crop 100/front.png');});
 it('a clean render is checked once and not re-rendered',async()=>{
  mocks.generate.mockImplementation(async()=>Response.json({images:[{url:'https://same/clean.png'}]}));
  const data=await (await POST(front())).json();
  expect(data.ok).toBe(true);expect(mocks.generate).toHaveBeenCalledTimes(1);
  expect(data.faceCheck).toMatchObject({ok:true,reasons:[],attempts:1,version:'face-check-v1'});
  expect(data.faceCheck.firstAttempt).toBeUndefined();
 });
 it('a failed check costs one render: it is flagged, not rendered again (fal bill, 2026-12-01)',async()=>{
  mocks.generate.mockImplementationOnce(async()=>Response.json({images:[{url:'https://generated/broken.png'}]}));
  const data=await (await POST(front())).json();
  expect(data.ok).toBe(true);expect(mocks.generate).toHaveBeenCalledTimes(1);
  expect(data.faceCheck).toMatchObject({ok:false,attempts:1});
  expect(data.faceCheck.reasons.length).toBeGreaterThan(0);
 });
 it('retryOnFaceFail renders once more and keeps the better render',async()=>{
  mocks.generate.mockImplementationOnce(async()=>Response.json({images:[{url:'https://generated/broken.png'}]}))
   .mockImplementationOnce(async()=>Response.json({images:[{url:'https://same/clean.png'}]}));
  const data=await (await POST(retry())).json();
  expect(data.ok).toBe(true);expect(mocks.generate).toHaveBeenCalledTimes(2);
  expect(data.faceCheck).toMatchObject({ok:true,attempts:2,firstAttempt:{ok:false}});
  // The released image is the second render with the real face pasted back, not the broken one.
  const out=await sharp(hosted.get(data.url)!).ensureAlpha().raw().toBuffer();
  expect(out.equals((await referencePixels(original)).data)).toBe(true);
 });
 it('two failed renders return the better one, flagged with reasons',async()=>{
  const data=await (await POST(retry())).json();
  expect(data.ok).toBe(true);expect(mocks.generate).toHaveBeenCalledTimes(2);
  expect(data.faceCheck.ok).toBe(false);expect(data.faceCheck.attempts).toBe(2);
  expect(data.faceCheck.reasons.length).toBeGreaterThan(0);
 });
 it('a failed retry keeps the first render and still reports the check',async()=>{
  mocks.generate.mockImplementationOnce(async()=>Response.json({images:[{url:'https://generated/broken.png'}]}))
   .mockImplementationOnce(async()=>Response.json({error:'fal down'},{status:502}));
  const data=await (await POST(retry())).json();
  expect(data.ok).toBe(true);expect(data.faceCheck).toMatchObject({ok:false,attempts:1});
 });
});
