import type { NextRequest } from 'next/server';
export const dynamic = 'force-dynamic';
const allowed = /^(status|stats|quota(?:\/(?:history|analytics))?|clients(?:\/[a-f0-9-]+)?|requests(?:\/[a-f0-9-]+(?:\/chunks)?)?|oauth\/(?:disconnect))$/;
async function proxy(request: NextRequest, context: {params:Promise<{path:string[]}>}) {
  const path=(await context.params).path.join('/');
  if(!allowed.test(path)) return Response.json({error:{code:'not_found'}},{status:404});
  // Reject cross-site browser calls before passing any bearer credential upstream.
  const origin=request.headers.get('origin');
  const expectedOrigin=process.env.ADMIN_PUBLIC_ORIGIN || `${request.nextUrl.protocol}//${request.headers.get('host')}`;
  if(origin && origin!==expectedOrigin) return Response.json({error:{code:'origin_not_allowed'}},{status:403});
  const authorization=request.headers.get('authorization');
  if(!authorization) return Response.json({error:{code:'unauthorized'}},{status:401});
  const controller=new AbortController();
  const abort=()=>controller.abort();request.signal.addEventListener('abort',abort,{once:true});
  const timeout=setTimeout(abort,60000);
  try {
    const upstream=await fetch(`${process.env.GATEWAY_INTERNAL_URL??'http://127.0.0.1:8787'}/admin/${path}${request.nextUrl.search}`,{
      method:request.method,headers:{authorization,'content-type':'application/json'},
      body:['GET','HEAD'].includes(request.method)?undefined:await request.text(),signal:controller.signal,cache:'no-store',redirect:'error'});
    // Admin responses are bounded JSON, never the model SSE transport.
    return new Response(await upstream.text(),{status:upstream.status,headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'}});
  } catch {return Response.json({error:{code:'gateway_unavailable'}},{status:502});}
  finally {clearTimeout(timeout);request.signal.removeEventListener('abort',abort);}
}
export {proxy as GET,proxy as POST,proxy as DELETE};
