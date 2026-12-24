/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { execFile } from "node:child_process";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { SourceError } from "./types.ts";

const run=promisify(execFile);
const fail=()=>new SourceError("network","无法安全使用宿主的代理设置。没有改用直连；请检查宿主代理或手动导入。");
type Network = {env: NodeJS.ProcessEnv; platform:NodeJS.Platform; fromSystem:(url:URL, signal?:AbortSignal)=>Promise<URL|undefined>};

function safeProxy(value: string): URL {
  try {
    const proxy=new URL(value.trim());
    if (!["http:","https:"].includes(proxy.protocol) || !proxy.hostname ||
        proxy.pathname!=="/" || proxy.search || proxy.hash) throw fail();
    return proxy;
  } catch { throw fail(); }
}

function hostPort(rule:string) {
  if (rule.startsWith("[")) {
    const match=/^(\[[0-9a-f:]+\])(?::(\d+))?$/i.exec(rule);
    return match ? {host:match[1],port:match[2]} : undefined;
  }
  if (isIP(rule)===6) return {host:"["+rule+"]",port:undefined};
  const m=/^([^:\s/]+)(?::(\d+))?$/.exec(rule);
  return m && {host:m[1],port:m[2]};
}

function v4(raw:string) {
  return isIP(raw)===4 ? raw.split(".").reduce((x,y)=>(x*256+Number(y))>>>0,0) : undefined;
}

export function proxyBypass(url:URL, raw:string) {
  const host=url.hostname.toLowerCase().replace(/\.$/,"");
  const port=url.port || (url.protocol==="https:"?"443":"80");
  return raw.toLowerCase().split(/[,\s]+/).some(token=>{
    if (token==="*") return true;
    const ip=host.replace(/^\[|\]$/g,"");
    if (token==="<local>") return !ip.includes(".") && !isIP(ip);
    const cidr=/^(\d+\.\d+\.\d+\.\d+)\/([0-9]{1,2})$/.exec(token);
    if(cidr) {
      const a=v4(ip), b=v4(cidr[1]), bits=Number(cidr[2]);
      return a!==undefined&&b!==undefined&&bits<=32&&(bits===0||((a>>>(32-bits))===(b>>>(32-bits))));
    }
    const range=/^(\d+\.\d+\.\d+\.\d+)-(\d+\.\d+\.\d+\.\d+)$/.exec(token);
    if(range){const x=v4(ip),a=v4(range[1]),b=v4(range[2]);return x!==undefined&&a!==undefined&&b!==undefined&&x>=a&&x<=b;}
    const parsed=hostPort(token.replace(/\.$/,""));
    if(!parsed || (parsed.port && parsed.port!==port)) return false;
    if(parsed.host.startsWith("*.") || parsed.host.startsWith(".")){
      const suffix=parsed.host.replace(/^\*?\./,"");
      return host.endsWith("."+suffix); // Exact apex requires its own rule.
    }
    return host===parsed.host;
  });
}

const opts=(signal?:AbortSignal)=>({signal,timeout:4000,maxBuffer:8192,windowsHide:true,encoding:"utf8" as const});

/** Resolve desktop settings without changing any user settings; unknown policy errs on the safe side. */
async function desktopProxy(url:URL, signal?:AbortSignal): Promise<URL|undefined> {
  if (process.platform==="win32") {
    const command=[
      "$ErrorActionPreference='Stop'",
      "$u=[uri]$env:WHALE_NETWORK_POLICY_TARGET",
      "$p=[System.Net.WebRequest]::GetSystemWebProxy()",
      "if ($p.IsBypassed($u)) { 'DIRECT' } else { $s=$p.GetProxy($u); if (!$s -or $s -eq $u) { throw 'Proxy configuration could not be resolved' }; $s.AbsoluteUri }",
    ].join("; ");
    try {
      const ps=join(process.env.SystemRoot??"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
      const result=(await run(ps,["-NoLogo","-NoProfile","-NonInteractive","-Command",command],{
        ...opts(signal),env:{...process.env,WHALE_NETWORK_POLICY_TARGET:url.origin+url.pathname},
      })).stdout.trim();
      if(result==="DIRECT") return;
      return safeProxy(result);
    } catch {signal?.throwIfAborted();throw fail();}
  }
  if (process.platform==="linux") {
    // A headless system service/container has no user desktop proxy policy.
    if(!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.XDG_CURRENT_DESKTOP) return;
    const desktop=process.env.XDG_CURRENT_DESKTOP??"";
    if(!/gnome|unity|cinnamon/i.test(desktop)) throw fail();
    const get=async (schema:string,key:string)=>(await run("gsettings",["get",schema,key],opts(signal))).stdout.trim();
    const unquote=(x:string)=>/^'([^']*)'$/.exec(x)?.[1]??"";
    try {
      const mode=unquote(await get("org.gnome.system.proxy","mode"));
      if(mode==="none") return;
      if(mode!=="manual") throw fail(); // PAC must be configured at process level on this host.
      const exclusions=await get("org.gnome.system.proxy","ignore-hosts");
      const ignores=Array.from(exclusions.matchAll(/'([^']+)'/g),m=>m[1]).join(",");
      if(proxyBypass(url,ignores)) return;
      const groups=url.protocol==="https:"?["https","http"]:["http"];
      for(const group of groups){
        const host=unquote(await get("org.gnome.system.proxy."+group,"host"));
        if(!host) continue;
        const port=await get("org.gnome.system.proxy."+group,"port");
        if(!/^[0-9]{1,5}$/.test(port) || Number(port)<1 || Number(port)>65535) throw fail();
        return safeProxy("http://"+(isIP(host)===6?"["+host+"]":host)+":"+port);
      }
      throw fail();
    } catch {signal?.throwIfAborted();throw fail();}
  }
  throw fail(); // Do not assume an unsupported platform's desktop policy allows direct connections.
}

export async function resolveNetworkProxy(url:URL,signal?:AbortSignal,
  network:Network={env:process.env,platform:process.platform,fromSystem:desktopProxy}):Promise<URL|undefined>{
  signal?.throwIfAborted();
  const env=network.env;
  const value = url.protocol==="https:" ?
    env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY :
    env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY;
  if(value) {
    if (proxyBypass(url,env.no_proxy??env.NO_PROXY??"")) return;
    return safeProxy(value);
  }
  return network.fromSystem(url,signal);
}

/**
 * Native ProxyEnv agent is configured per operation, never changes global
 * configuration and never falls back after proxy rejection/TLS failure.
 * The caller decides policy using original URL before passing a pinned address.
 */
export async function networkAgent(url:URL,signal?:AbortSignal) {
  const proxy=await resolveNetworkProxy(url,signal);
  return networkAgentForProxy(url,proxy);
}

/** Build a fresh connection for a proxy route that was already resolved and policy-checked. */
export function networkAgentForProxy(url:URL,proxy:URL|undefined) {
  const Agent=url.protocol==="https:"?HttpsAgent:HttpAgent;
  if(!proxy) return new Agent({keepAlive:false});
  const [major,minor]=process.versions.node.split(".").map(Number);
  if(major<24 || (major===24&&minor<5)) throw fail(); // Do not silently ignore an unsupported option.
  // Pass only the resolved proxy in this per-request agent so ambient NO_PROXY or
  // process proxy changes cannot alter routing behind our back.
  return new Agent({keepAlive:false,proxyEnv:{HTTP_PROXY:proxy.href,HTTPS_PROXY:proxy.href,NO_PROXY:"",no_proxy:""}});
}
