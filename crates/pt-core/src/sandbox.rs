//! Isolated loopback sandbox server for untrusted artifacts and plugin surfaces.

use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock, Weak};
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::{Path as AxumPath, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::Response,
    routing::{any, get},
    Router,
};
use pt_bridge::{SandboxContentKind, SshHostConfig};
use pt_host::artifact_policy::{
    check_allowed, resolve_subasset, ArtifactPolicy, SubassetError, MAX_ARTIFACT_BYTES,
};

use crate::core::Inner;
use crate::helper_manager::{HelperManager, RemoteArtifactError, RemoteArtifactReadRequest};

const FILE_CSP: &str = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'";
const PLUGIN_CSP: &str = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'";

const BASE_STYLE: &str = "html,body{margin:0;padding:18px;background:var(--background);color:var(--foreground);font-family:system-ui,-apple-system,sans-serif;line-height:1.5}a{color:var(--link)}pre{white-space:pre-wrap;word-break:break-word;margin:0;padding:12px;background:var(--card);border:1px solid var(--card-border);border-radius:8px;color:var(--foreground);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}h1,h2,h3{line-height:1.25;color:var(--foreground)}code{background:var(--card);color:var(--code-foreground);padding:1px 4px;border-radius:4px}pre code{background:transparent;color:inherit;padding:0;border-radius:0}hr{border:0;border-top:1px solid var(--border)}.image-wrap{display:flex;justify-content:center}img{max-width:100%;height:auto}";
const EMBED_FLUSH_STYLE: &str = "html,body{margin:0;padding:0;background:transparent;}";
const EMBED_WRAPPER_STYLE: &str = "html,body{margin:0;padding:0;background:transparent;color:var(--foreground);font-family:system-ui,-apple-system,sans-serif;line-height:1.5}a{color:var(--link)}pre{white-space:pre-wrap;word-break:break-word;margin:0;padding:12px;background:var(--card);border:1px solid var(--card-border);border-radius:8px;color:var(--foreground);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}h1,h2,h3{line-height:1.25;color:var(--foreground)}code{background:var(--card);color:var(--code-foreground);padding:1px 4px;border-radius:4px}pre code{background:transparent;color:inherit;padding:0;border-radius:0}hr{border:0;border-top:1px solid var(--border)}.image-wrap{display:flex;justify-content:center}img{max-width:100%;height:auto}";

const THEME_VARS_STYLE: &str = ":root{--background:#0e0f12;--content:#0e0f12;--card:#1b1c21;--sidebar:#141519;--card-border:#34363d;--border:#34363d;--foreground:#dcdcdc;--muted-foreground:#969696;--placeholder:#7c7c82;--code-foreground:#ff8cb4;--primary:#78c8ff;--primary-foreground:#0e0f12;--secondary:#26282f;--secondary-foreground:#dcdcdc;--accent:#78c8ff;--link:#64b4ff;--success:#50dc50;--warning:#ffb432;--error:#ff6464;--chart-1:#78c8ff;--chart-2:#50dc50;--chart-3:#ffb432;--chart-4:#c8a0ff;--chart-5:#50c8dc;--chart-6:#ff8cb4}:root.light{--background:#ffffff;--content:#ffffff;--card:#eeeeee;--sidebar:#f5f5f7;--card-border:#d0d0d6;--border:#d0d0d6;--foreground:#1e1e1e;--muted-foreground:#6e6e73;--placeholder:#787878;--code-foreground:#820050;--primary:#0064dc;--primary-foreground:#ffffff;--secondary:#e1e1e5;--secondary-foreground:#1e1e1e;--accent:#0064dc;--link:#0050c8;--success:#008200;--warning:#b45a00;--error:#b40000;--chart-1:#0064dc;--chart-2:#008200;--chart-3:#b45a00;--chart-4:#8246c8;--chart-5:#0082b4;--chart-6:#820050}";

const SANDBOX_BRIDGE_SCRIPT: &str = r##"(function(){
  var nonce=__NONCE__;
  const inline=__INLINE__, overlay=__OVERLAY__;
  const channel=new MessageChannel();
  const port=channel.port1;
  const send=(kind,data={})=>{try{port.postMessage({kind,frame_nonce:nonce,...data});}catch(e){}};
  if (document.currentScript) document.currentScript.remove();
  for (const key of ["open","write","writeln"]) {
    Object.defineProperty(document,key,{value:()=>{},writable:false,configurable:false});
  }
  var lastSig=null;
  var root=document.documentElement;
  function applyTheme(variant,vars){
    var isLight=variant==="light";
    var applied={};
    if (vars && typeof vars==="object") {
      var keys=Object.keys(vars);
      for (var i=0;i<keys.length;i++) {
        var k=keys[i];
        var v=vars[k];
        if (typeof k==="string" && /^--[a-z0-9-]+$/i.test(k) && typeof v==="string") {
          root.style.setProperty(k,v);
          applied[k]=v;
        }
      }
    }
    root.classList.toggle("light",isLight);
    root.classList.toggle("dark",!isLight);
    if(root.hasAttribute("data-pt-theme")) root.style.colorScheme=isLight?"light":"dark";
    var sig=JSON.stringify({v:isLight?"light":"dark",vars:applied});
    if (sig!==lastSig) {
      lastSig=sig;
      var detail={variant:isLight?"light":"dark",light:isLight,vars:applied};
      try {
        root.dispatchEvent(new CustomEvent("themechange",{bubbles:true,detail:detail}));
      } catch (e) {}
    }
  }
  var keymap=Object.create(null);
  // The transferred port belongs to this document, unlike a navigable WindowProxy.
  port.onmessage=({data:d})=>{
    if (!d || d.frame_nonce!==nonce) return;
    if (d.kind==="pt_theme_sync") applyTheme(d.variant,d.vars);
    if (d.kind==="pt_keymap_sync" && d.keymap && typeof d.keymap==="object") {
      var next=Object.create(null);
      var ks=Object.keys(d.keymap);
      for (var i=0;i<ks.length;i++) {
        var chord=ks[i], act=d.keymap[chord];
        if (typeof chord==="string" && typeof act==="string" && act) next[chord]=act;
      }
      keymap=next;
    }
    if (d.kind==="pt_sandbox_cap" && inline) root.style.overflow=d.capped?"auto":"hidden";
    if (d.kind==="pt_point_mode" && overlay) {
      enabled=!!d.enabled;
      if (!enabled) clearHover();
      root.style.cursor=enabled?"crosshair":"";
    }
    if (d.kind==="pt_restore_scroll") {
      const restore=()=>window.scrollTo(0,Number(d.top)||0);
      if(document.readyState==="complete") requestAnimationFrame(restore);
      else window.addEventListener("load",()=>requestAnimationFrame(restore),{once:true});
    }
  };
  parent.postMessage({kind:"pt_sandbox_ready",frame_nonce:nonce},"*",[channel.port2]);
  window.addEventListener("pagehide",()=>{send("pt_sandbox_leaving"); port.close();});
  // Forward only host-synced allowlisted actions and unhandled Escape to the
  // host SandboxFrame over the existing MessagePort.
  function chordOf(e){
    var code=e.code;
    if(!code) return "";
    if(!e.metaKey && !e.ctrlKey && !e.altKey) return "";
    var mods=[];
    if(e.metaKey) mods.push("Meta");
    if(e.ctrlKey) mods.push("Ctrl");
    if(e.altKey) mods.push("Alt");
    if(e.shiftKey) mods.push("Shift");
    return mods.join("+")+"+"+code;
  }
  function sandboxActionFor(e){
    if(e.key==="Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) return "escape";
    var chord=chordOf(e);
    return chord ? (keymap[chord] || null) : null;
  }
  window.addEventListener("keydown",e=>{
    if(!e.isTrusted || e.repeat || e.isComposing || e.keyCode===229 || e.defaultPrevented) return;
    const action=sandboxActionFor(e);
    if(!action) return;
    if(action!=="escape") e.preventDefault();
    send("pt_sandbox_action",{action});
  });
  const reportError=error=>send("pt_sandbox_error",{message:String(error).slice(0,1000)});
  window.addEventListener("error",e=>reportError(e.message));
  window.addEventListener("unhandledrejection",e=>reportError(e.reason));
  const MAX_REF_TEXT=20000, MAX_REF_LABEL=200;
  function sliceUtf16(s,max){
    if(s.length<=max) return {value:s,truncated:false};
    var end=max;
    if(end>0){
      var c=s.charCodeAt(end-1);
      if(c>=0xD800 && c<=0xDBFF) end--;
    }
    return {value:s.slice(0,end),truncated:true};
  }
  var refToken=0, usedRefToken=0, refTokenAt=0;
  document.addEventListener("click",function(e){
    if(e.isTrusted && !enabled){ refToken++; refTokenAt=Date.now(); }
  },true);
  document.addEventListener("keydown",function(e){
    if(e.isTrusted && !enabled && (e.key==="Enter" || e.key===" ")){ refToken++; refTokenAt=Date.now(); }
  },true);
  function addToPrompt(opts){
    try{
      if(enabled) return false;
      if(!navigator.userActivation || !navigator.userActivation.isActive) return false;
      if(!refToken || refToken===usedRefToken || (Date.now()-refTokenAt)>1000) return false;
      if(!opts || typeof opts!=="object") return false;
      if(typeof opts.text!=="string") return false;
      var textRes=sliceUtf16(opts.text,MAX_REF_TEXT);
      if(!textRes.value.trim()) return false;
      var rawLabel=typeof opts.label==="string" ? opts.label.replace(/\s+/g," ").trim() : "";
      var labelRes=sliceUtf16(rawLabel,MAX_REF_LABEL);
      var truncated=textRes.truncated || labelRes.truncated;
      usedRefToken=refToken;
      send("pt_sandbox_reference",{label:labelRes.value,text:textRes.value,truncated:truncated});
      return true;
    }catch(e){ return false; }
  }
  try{
    Object.defineProperty(window,"polytome",{
      value:Object.freeze({addToPrompt:addToPrompt}),
      writable:false,
      configurable:false
    });
  }catch(e){}
  // connect-src stays closed. Retain the original Blob until its URL is revoked.
  const blobs=new Map();
  const createURL=URL.createObjectURL.bind(URL), revokeURL=URL.revokeObjectURL.bind(URL);
  URL.createObjectURL=value=>{
    const url=createURL(value);
    if(value instanceof Blob) blobs.set(url,value);
    return url;
  };
  URL.revokeObjectURL=url=>{blobs.delete(url); revokeURL(url);};
  document.addEventListener("click",e=>{
    if(enabled) return;
    const a=e.composedPath().find(node=>node instanceof HTMLAnchorElement);
    if(!a) return;
    const href=a.getAttribute("href")||"";
    if(href.startsWith("#")) return;
    e.preventDefault();
    if(a.hasAttribute("download")) {
      if(!navigator.userActivation?.isActive || !/^(data:|blob:)/i.test(href)) return;
      try {
        let blob=blobs.get(href);
        if(/^data:/i.test(href) && href.length<=24000000) {
          const comma=href.indexOf(",");
          if(comma<0) return;
          const body=decodeURIComponent(href.slice(comma+1));
          const bytes=/;base64$/i.test(href.slice(0,comma)) ? Uint8Array.from(atob(body),c=>c.charCodeAt(0)) : body;
          blob=new Blob([bytes]);
        }
        if(blob && blob.size<=16777216) send("pt_sandbox_download",{name:a.download,blob});
      } catch(err) { reportError(err); }
    } else if(!e.isTrusted || (navigator.userActivation && !navigator.userActivation.isActive)) return;
    else if(/^file:\/\/(?:localhost)?\//i.test(href)) send("pt_sandbox_open_file",{href});
    else if(/^https?:\/\//i.test(href)) send("pt_sandbox_open_url",{href});
  },true);
  document.addEventListener("mouseup",e=>{
    if(enabled || !overlay || !e.isTrusted) return;
    const sel=getSelection();
    if(!sel || sel.isCollapsed || !sel.rangeCount) return;
    const r=sel.getRangeAt(0).getBoundingClientRect();
    send("pt_sandbox_selection",{text_quote:String(sel).slice(0,20000),selector:pick(e.target),rect:{x:r.x,y:r.y}});
  });
  if(inline) {
  root.style.overflow="hidden";
  var lastHeight=-1;
  var rafId=0;
  function measure(){
    var b=document.body;
    var d=document.documentElement;
    if (!b || !d) return 0;
    var bodyRect=b.getBoundingClientRect();
    var h=Math.ceil(Math.max(b.scrollHeight, bodyRect.height));
    var children=b.children;
    var top=bodyRect.top;
    for (var i=0; i<children.length; i++) {
      var c=children[i];
      if (c.tagName==="SCRIPT" || c.tagName==="STYLE") continue;
      var cr=c.getBoundingClientRect();
      var bottom=Math.ceil(cr.bottom - top);
      if (bottom > h) h=bottom;
    }
    return Math.max(0, h);
  }
  const samples=[];
  let cooling=false;
  function report(){
    rafId=0;
    var h=measure();
    if (h===lastHeight || cooling) return;
    const now=performance.now();
    samples.push({h,now});
    while(samples.length>40 || samples[0].now<now-2000) samples.shift();
    if(samples.length===40 && new Set(samples.map(s=>s.h)).size<=8) {
      var stable=Math.max.apply(null,samples.map(s=>s.h));
      cooling=true;
      samples.length=0;
      if(stable!==lastHeight) {
        lastHeight=stable;
        send("pt_sandbox_resize",{height:stable});
      }
      setTimeout(()=>{cooling=false;schedule();},2000);
      return;
    }
    lastHeight=h;
    send("pt_sandbox_resize",{height:h});
  }
  function schedule(){
    if (!rafId) rafId=requestAnimationFrame(report);
  }
  const ro=new ResizeObserver(schedule);
  ro.observe(root);
  document.addEventListener("DOMContentLoaded",()=>{if(document.body) ro.observe(document.body);});
  window.addEventListener("resize", schedule, {passive:true});
  window.addEventListener("load", schedule);
  }
  var enabled=false;
  var hovered=null;
  var style=document.createElement("style");
  style.textContent=".__pt_hover{outline:2px solid #e5c486 !important;outline-offset:2px !important;cursor:crosshair !important}";
  if (document.head) document.head.appendChild(style);
  function clearHover(){ if (hovered) { hovered.classList.remove("__pt_hover"); hovered=null; } }
  function pick(el){
    var parts=[];
    var node=el;
    while (node && node.nodeType===1 && parts.length<6) {
      var tag=node.tagName.toLowerCase();
      var id=node.id?("#"+node.id):"";
      var cls=(node.classList && node.classList.length)?("."+Array.prototype.slice.call(node.classList).filter(function(c){return c!=="__pt_hover";}).join(".")):"";
      parts.unshift(tag+id+cls);
      node=node.parentElement;
    }
    return parts.join(" > ");
  }
  window.addEventListener("scroll", function(){
    var sc=document.scrollingElement||document.documentElement||document.body;
    if (!sc) return;
    var top=window.scrollY||sc.scrollTop||0;
    var follow=(sc.scrollHeight - top - window.innerHeight) < 32;
    send("pt_sandbox_scroll",{top:top,follow:follow});
  }, {passive:true});
  if(!overlay) return;
  document.addEventListener("pointerover", function(ev){
    if (!enabled) return;
    var el=ev.target && ev.target.nodeType===1 ? ev.target : null;
    if (!el) return;
    if (hovered!==el) { clearHover(); hovered=el; el.classList.add("__pt_hover"); }
  }, true);
  document.addEventListener("click", function(ev){
    if (!enabled) return;
    var el=ev.target && ev.target.nodeType===1 ? ev.target : document.body;
    if (!el) return;
    ev.preventDefault();
    if (ev.stopPropagation) ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    var r=el.getBoundingClientRect();
    var tag=el.tagName?el.tagName.toLowerCase():"element";
    var text=(el.innerText||el.textContent||"").toString().slice(0,20000);
    send("pt_sandbox_point",{
      selector:(pick(el)||tag).slice(0,500),
      tag:tag,
      text_quote:text,
      rect:{x:r.x,y:r.y,width:r.width,height:r.height}
    });
  }, true);
  document.addEventListener("auxclick", function(ev){ if (enabled) { ev.preventDefault(); ev.stopPropagation(); } }, true);
  document.addEventListener("submit", function(ev){ if (enabled) { ev.preventDefault(); ev.stopPropagation(); } }, true);
})();"##;

#[derive(Debug, Clone)]
pub(crate) struct TicketState {
    pub frame_nonce: String,
    pub enable_pointing_overlay: bool,
    pub inline_embed: bool,
    pub target: TicketTarget,
}

#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub(crate) enum TicketTarget {
    File {
        payload: FilePayload,
        layout: FileLayout,
    },
    PluginSurface {
        session_key: String,
        plugin: String,
    },
}

const MAX_SUBASSET_CACHE_ENTRIES: usize = 64;
const MAX_SUBASSET_CACHE_BYTES: usize = 16 * 1024 * 1024;
const MAX_SINGLE_CACHED_SUBASSET_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct SubassetCache {
    entries: HashMap<String, Vec<u8>>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl SubassetCache {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        self.entries.get(key).cloned()
    }

    fn insert(&mut self, key: String, bytes: Vec<u8>) {
        if bytes.len() > MAX_SINGLE_CACHED_SUBASSET_BYTES {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            self.order.retain(|k| k != &key);
        }
        while self.entries.len() >= MAX_SUBASSET_CACHE_ENTRIES
            || self.total_bytes.saturating_add(bytes.len()) > MAX_SUBASSET_CACHE_BYTES
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        self.order.push_back(key.clone());
        self.entries.insert(key, bytes);
    }
}

#[derive(Clone)]
pub(crate) struct RemoteArtifactPayload {
    pub helpers: Arc<HelperManager>,
    pub host_id: String,
    pub ssh_config: Option<SshHostConfig>,
    pub project_path: String,
    pub declared_cwds: Vec<String>,
    pub session_dir: Option<String>,
    pub session_id: String,
    pub data_path: Option<String>,
    pub artifact_path: String,
    pub initial_bytes: Arc<Vec<u8>>,
    cache: Arc<StdMutex<SubassetCache>>,
}

impl std::fmt::Debug for RemoteArtifactPayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteArtifactPayload")
            .field("host_id", &self.host_id)
            .field("session_id", &self.session_id)
            .field("artifact_path", &self.artifact_path)
            .finish()
    }
}

impl RemoteArtifactPayload {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        helpers: Arc<HelperManager>,
        host_id: String,
        ssh_config: Option<SshHostConfig>,
        project_path: String,
        declared_cwds: Vec<String>,
        session_dir: Option<String>,
        session_id: String,
        data_path: Option<String>,
        artifact_path: String,
        initial_bytes: Vec<u8>,
    ) -> Self {
        Self {
            helpers,
            host_id,
            ssh_config,
            project_path,
            declared_cwds,
            session_dir,
            session_id,
            data_path,
            artifact_path,
            initial_bytes: Arc::new(initial_bytes),
            cache: Arc::new(StdMutex::new(SubassetCache::default())),
        }
    }

    async fn fetch_subasset(&self, subpath: &str) -> Result<Vec<u8>, Response> {
        // Syntactic pre-validation matching `pt_host::artifact_policy::resolve_subasset`
        // so denied paths never consult the cache or cross the wire.
        if subpath.is_empty() || subpath.contains('\0') || subpath.contains('\\') {
            return Err(text_response(StatusCode::FORBIDDEN, "Forbidden", FILE_CSP));
        }
        for component in Path::new(subpath).components() {
            match component {
                Component::Normal(name) => {
                    if name
                        .to_string_lossy()
                        .eq_ignore_ascii_case("credential.json")
                    {
                        return Err(text_response(StatusCode::FORBIDDEN, "Forbidden", FILE_CSP));
                    }
                }
                Component::CurDir => {}
                _ => {
                    return Err(text_response(StatusCode::FORBIDDEN, "Forbidden", FILE_CSP));
                }
            }
        }

        if let Some(cached) = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(subpath)
        {
            return Ok(cached);
        }

        let res = self
            .helpers
            .read_artifact_or_subasset(
                &self.host_id,
                self.ssh_config.as_ref(),
                RemoteArtifactReadRequest {
                    project_path: self.project_path.clone(),
                    declared_cwds: self.declared_cwds.clone(),
                    session_dir: self.session_dir.clone(),
                    session_id: self.session_id.clone(),
                    data_path: self.data_path.clone(),
                    artifact_path: self.artifact_path.clone(),
                    subasset_rel_path: subpath.to_string(),
                },
            )
            .await
            .map_err(|err| match err {
                RemoteArtifactError::AccessDenied(_) | RemoteArtifactError::InvalidPath(_) => {
                    text_response(StatusCode::FORBIDDEN, "Forbidden", FILE_CSP)
                }
                RemoteArtifactError::NotFound(_) => {
                    text_response(StatusCode::NOT_FOUND, "Not found", FILE_CSP)
                }
                RemoteArtifactError::TooLarge { .. } => text_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Artifact too large",
                    FILE_CSP,
                ),
                RemoteArtifactError::HelperUnavailable(_) | RemoteArtifactError::Transport(_) => {
                    text_response(
                        StatusCode::BAD_GATEWAY,
                        "Remote artifact helper unavailable",
                        FILE_CSP,
                    )
                }
            })?;

        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(subpath.to_string(), res.bytes.clone());
        Ok(res.bytes)
    }
}

#[derive(Debug, Clone)]
pub(crate) enum FilePayload {
    Local(ArtifactPolicy),
    Remote(RemoteArtifactPayload),
    InMemory { bytes: Vec<u8> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileLayout {
    Html,
    Markdown,
    Text,
    Image { mime: &'static str },
}

const TICKET_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_TICKETS: usize = 512;

#[derive(Debug, Clone)]
pub(crate) struct StoredTicket {
    pub state: TicketState,
    pub last_accessed: Instant,
}

pub(crate) struct SandboxState {
    port: u16,
    tickets: Arc<StdRwLock<HashMap<String, StoredTicket>>>,
}

impl SandboxState {
    pub(crate) fn new(port: u16) -> Self {
        Self {
            port,
            tickets: Arc::new(StdRwLock::new(HashMap::new())),
        }
    }

    pub(crate) fn port(&self) -> u16 {
        self.port
    }

    pub(crate) fn tickets(&self) -> Arc<StdRwLock<HashMap<String, StoredTicket>>> {
        self.tickets.clone()
    }

    pub(crate) fn insert(&self, ticket: String, state: TicketState) {
        self.insert_at(ticket, state, Instant::now());
    }

    fn insert_at(&self, ticket: String, state: TicketState, now: Instant) {
        if let Ok(mut map) = self.tickets.write() {
            map.retain(|_, entry| now.saturating_duration_since(entry.last_accessed) < TICKET_TTL);
            while map.len() >= MAX_TICKETS {
                let oldest = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_accessed)
                    .map(|(k, _)| k.clone());
                match oldest {
                    Some(key) => {
                        map.remove(&key);
                    }
                    None => break,
                }
            }
            map.insert(
                ticket,
                StoredTicket {
                    state,
                    last_accessed: now,
                },
            );
        }
    }

    pub(crate) fn revoke(&self, ticket: &str) -> bool {
        self.tickets
            .write()
            .ok()
            .and_then(|mut map| map.remove(ticket))
            .is_some()
    }

    pub(crate) fn revoke_by_url(&self, sandbox_url: &str) -> bool {
        let Some(ticket) = ticket_id_from_url(sandbox_url) else {
            return false;
        };
        self.revoke(ticket)
    }
}

fn ticket_id_from_url(sandbox_url: &str) -> Option<&str> {
    let (_, after_prefix) = sandbox_url.split_once("/sandbox/")?;
    let id = after_prefix.split(['/', '?', '#']).next()?;
    (!id.is_empty()).then_some(id)
}

#[derive(Clone)]
pub(crate) struct SandboxContext {
    pub tickets: Arc<StdRwLock<HashMap<String, StoredTicket>>>,
    pub core: Weak<Inner>,
}

#[derive(Clone)]
pub struct SandboxHost {
    pub port: u16,
    pub wrap: Arc<dyn Fn(Router) -> Router + Send + Sync>,
}

pub(crate) async fn serve(
    listener: tokio::net::TcpListener,
    host: Option<SandboxHost>,
    context: SandboxContext,
) {
    let app = Router::new()
        .route(
            PLAY_PATH,
            get(async || runtime_response(include_bytes!("../vendor/tailwind/play-3.4.17.js"))),
        )
        .route(
            BROWSER_PATH,
            get(async || runtime_response(include_bytes!("../vendor/tailwind/browser-4.3.5.js"))),
        )
        .route("/sandbox/{ticket}", any(handle_root))
        .route("/sandbox/{ticket}/{*subpath}", any(handle_subpath))
        .with_state(context);
    let app = match host {
        Some(host) => (host.wrap)(app),
        None => app,
    };
    let _ = axum::serve(listener, app).await;
}

async fn handle_root(
    State(ctx): State<SandboxContext>,
    AxumPath(ticket): AxumPath<String>,
    req: Request,
) -> Response {
    serve_ticket(ctx, ticket, "index.html".to_string(), req).await
}

async fn handle_subpath(
    State(ctx): State<SandboxContext>,
    AxumPath((ticket, subpath)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    serve_ticket(ctx, ticket, subpath, req).await
}

async fn serve_ticket(
    ctx: SandboxContext,
    ticket: String,
    subpath: String,
    req: Request,
) -> Response {
    let now = Instant::now();
    let ticket_state = ctx.tickets.write().ok().and_then(|mut map| {
        let expired = map
            .get(&ticket)
            .is_some_and(|entry| now.saturating_duration_since(entry.last_accessed) >= TICKET_TTL);
        if expired {
            map.remove(&ticket);
            return None;
        }
        let entry = map.get_mut(&ticket)?;
        entry.last_accessed = now;
        Some(entry.state.clone())
    });
    let Some(ticket_state) = ticket_state else {
        return text_response(StatusCode::NOT_FOUND, "Unknown sandbox ticket", FILE_CSP);
    };
    let normalized = subpath.trim_start_matches('/');
    let normalized = if normalized.is_empty() {
        "index.html"
    } else {
        normalized
    };
    match &ticket_state.target {
        TicketTarget::File { payload, layout } => {
            let method = req.method().clone();
            if method != Method::GET && method != Method::HEAD {
                return text_response(
                    StatusCode::METHOD_NOT_ALLOWED,
                    "Method not allowed",
                    FILE_CSP,
                );
            }
            serve_file(
                &ticket_state,
                payload,
                *layout,
                normalized,
                method == Method::HEAD,
            )
            .await
        }
        TicketTarget::PluginSurface {
            session_key,
            plugin,
            ..
        } => serve_plugin(&ctx, &ticket_state, session_key, plugin, normalized, req).await,
    }
}

const PLAY_PATH: &str = "/tailwind/play.js";
const BROWSER_PATH: &str = "/tailwind/browser.js";

fn runtime_response(script: &'static [u8]) -> Response {
    build_response(StatusCode::OK, "application/javascript", script, FILE_CSP)
}

fn runtime_path(src: &str) -> Option<&'static str> {
    let url = src.trim().split(['?', '#']).next()?;
    if let Some(path) = url.strip_prefix("https://www.gstatic.com/antigravity/") {
        let dir = path.strip_suffix("/tailwindcss.min.js")?;
        return dir.split('/').all(|segment| !matches!(segment, "" | "." | "..")
            && segment.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))).then_some(PLAY_PATH);
    }
    if url == "https://cdn.tailwindcss.com" || url == "https://cdn.tailwindcss.com/" {
        return Some(PLAY_PATH);
    }
    if let Some(version) = url.strip_prefix("https://cdn.tailwindcss.com/") {
        return matches_version(version.trim_end_matches('/'), "3").then_some(PLAY_PATH);
    }
    let package = url
        .strip_prefix("https://cdn.jsdelivr.net/npm/")
        .or_else(|| url.strip_prefix("https://unpkg.com/"))?;
    let suffix = package.strip_prefix("@tailwindcss/browser")?;
    let version = suffix
        .strip_suffix("/dist/index.global.js")
        .unwrap_or(suffix)
        .trim_end_matches('/');
    (version.is_empty() || version == "@latest" || matches_version(version, "@4"))
        .then_some(BROWSER_PATH)
}

fn matches_version(version: &str, major: &str) -> bool {
    let mut parts = version.split('.');
    parts.next() == Some(major)
        && parts.all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()))
}

fn artifact_html(state: &TicketState, html: &str, head: bool) -> Response {
    let body = decorate_html(html, state.enable_pointing_overlay, state.inline_embed, &state.frame_nonce);
    html_response(StatusCode::OK, body, head, FILE_CSP)
}

async fn read_artifact(path: PathBuf) -> Result<Vec<u8>, Response> {
    match tokio::task::spawn_blocking(move || {
        pt_fleet::host_fs::read_bounded(&path, MAX_ARTIFACT_BYTES)
    }).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(pt_fleet::HostFsError::FileTooLarge { .. })) => {
            Err(text_response(StatusCode::PAYLOAD_TOO_LARGE, "Artifact too large", FILE_CSP))
        }
        _ => Err(text_response(StatusCode::NOT_FOUND, "Not found", FILE_CSP)),
    }
}

async fn serve_file(
    state: &TicketState,
    payload: &FilePayload,
    layout: FileLayout,
    subpath: &str,
    head: bool,
) -> Response {
    if subpath.is_empty() || subpath == "index.html" {
        let bytes = match read_payload(payload).await {
            Ok(bytes) => bytes,
            Err(response) => return response,
        };
        let body = match layout {
            FileLayout::Html => {
                return artifact_html(state, &String::from_utf8_lossy(&bytes), head);
            }
            FileLayout::Markdown | FileLayout::Text | FileLayout::Image { .. } => {
                render_wrapper_html(
                    layout,
                    &bytes,
                    state.enable_pointing_overlay,
                    state.inline_embed,
                    &state.frame_nonce,
                )
            }
        };
        return html_response(StatusCode::OK, body, head, FILE_CSP);
    }
    match layout {
        FileLayout::Html => {
            let (bytes, mime) = match payload {
                FilePayload::Local(policy) => {
                    let resolved = match resolve_subasset(policy, subpath) {
                        Ok(path) => path,
                        Err(SubassetError::Denied) => {
                            return text_response(StatusCode::FORBIDDEN, "Forbidden", FILE_CSP);
                        }
                        Err(SubassetError::Missing) => {
                            return text_response(StatusCode::NOT_FOUND, "Not found", FILE_CSP);
                        }
                    };
                    let bytes = match read_artifact(resolved.clone()).await {
                        Ok(bytes) => bytes,
                        Err(response) => return response,
                    };
                    let mime = mime_for_path(&resolved);
                    (bytes, mime)
                }
                FilePayload::Remote(remote) => {
                    let bytes = match remote.fetch_subasset(subpath).await {
                        Ok(bytes) => bytes,
                        Err(response) => return response,
                    };
                    let mime = mime_for_path(Path::new(subpath));
                    (bytes, mime)
                }
                FilePayload::InMemory { .. } => {
                    return text_response(StatusCode::NOT_FOUND, "Not found", FILE_CSP);
                }
            };
            if mime.starts_with("text/html") {
                return artifact_html(state, &String::from_utf8_lossy(&bytes), head);
            }
            let content_type = if mime.starts_with("text/")
                || mime == "application/javascript"
                || mime == "application/json"
            {
                format!("{mime}; charset=utf-8")
            } else {
                mime.to_string()
            };
            let body = if head { Vec::new() } else { bytes };
            build_response(StatusCode::OK, &content_type, body, FILE_CSP)
        }
        _ => text_response(StatusCode::NOT_FOUND, "Not found", FILE_CSP),
    }
}

async fn read_payload(payload: &FilePayload) -> Result<Vec<u8>, Response> {
    match payload {
        FilePayload::InMemory { bytes } => Ok(bytes.clone()),
        FilePayload::Remote(remote) => Ok((*remote.initial_bytes).clone()),
        FilePayload::Local(policy) => {
            let canonical = match std::fs::canonicalize(&policy.path) {
                Ok(path) => path,
                Err(_) => return Err(text_response(StatusCode::NOT_FOUND, "Not found", FILE_CSP)),
            };
            if check_allowed(
                &canonical,
                &policy.main_roots,
                &policy.deny_prefixes,
                policy.scratch_root.as_deref(),
            )
            .is_err()
            {
                return Err(text_response(StatusCode::FORBIDDEN, "Forbidden", FILE_CSP));
            }
            read_artifact(canonical).await
        }
    }
}

async fn serve_plugin(
    ctx: &SandboxContext,
    state: &TicketState,
    session_key: &str,
    plugin: &str,
    subpath: &str,
    req: Request,
) -> Response {
    if !valid_plugin_subpath(subpath) {
        return text_response(StatusCode::FORBIDDEN, "Forbidden", PLUGIN_CSP);
    }
    let method = req.method().clone();
    let query = parse_query(req.uri().query());
    let content_type = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let body = match axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(bytes) => bytes.to_vec(),
        Err(_) => {
            return text_response(
                StatusCode::BAD_REQUEST,
                "Request body too large",
                PLUGIN_CSP,
            )
        }
    };
    let Some(inner) = ctx.core.upgrade() else {
        return text_response(StatusCode::GONE, "Sandbox backend unavailable", PLUGIN_CSP);
    };
    let body_option = if body.is_empty() { None } else { Some(body) };
    let parts = crate::core::PluginProxyParts {
        method,
        path: subpath.to_string(),
        query,
        body: body_option,
        content_type,
    };
    match crate::core::proxy_plugin_http(&inner, session_key, plugin, parts).await {
        Ok(response) => {
            let status = StatusCode::from_u16(response.status).unwrap_or(StatusCode::BAD_GATEWAY);
            let content_type = response
                .content_type
                .unwrap_or_else(|| "application/octet-stream".to_string());
            if content_type.to_ascii_lowercase().starts_with("text/html") {
                let html = String::from_utf8_lossy(&response.body).into_owned();
                let html = decorate_html(
                    &html,
                    state.enable_pointing_overlay,
                    false,
                    &state.frame_nonce,
                );
                html_response(status, html, false, PLUGIN_CSP)
            } else {
                build_response(status, &content_type, response.body, PLUGIN_CSP)
            }
        }
        Err(error) => text_response(
            StatusCode::BAD_GATEWAY,
            format!("Plugin surface unavailable: {}", error.message),
            PLUGIN_CSP,
        ),
    }
}

fn valid_plugin_subpath(subpath: &str) -> bool {
    if subpath.is_empty() || subpath.contains('\0') || subpath.contains('\\') {
        return false;
    }
    for component in Path::new(subpath).components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            _ => return false,
        }
    }
    true
}

fn build_response(
    status: StatusCode,
    content_type: &str,
    body: impl Into<Body>,
    csp: &'static str,
) -> Response {
    let mut response = Response::new(body.into());
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(content_type)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(csp),
    );
    response
}

fn html_response(status: StatusCode, body: String, head: bool, csp: &'static str) -> Response {
    let bytes = if head { Vec::new() } else { body.into_bytes() };
    build_response(status, "text/html; charset=utf-8", bytes, csp)
}

fn text_response(status: StatusCode, message: impl AsRef<str>, csp: &'static str) -> Response {
    build_response(
        status,
        "text/plain; charset=utf-8",
        message.as_ref().as_bytes().to_vec(),
        csp,
    )
}

/// Classify an artifact file and produce the `raw_text` preview carried on its ticket.
pub(crate) fn classify_file(
    path: &Path,
    bytes: &[u8],
) -> (SandboxContentKind, FileLayout, Option<String>) {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "html" | "htm" | "xhtml" => (SandboxContentKind::Html, FileLayout::Html, None),
        "md" | "markdown" => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            (
                SandboxContentKind::Markdown,
                FileLayout::Markdown,
                Some(text),
            )
        }
        "mmd" | "mermaid" => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            (SandboxContentKind::Markdown, FileLayout::Text, Some(text))
        }
        "svg" => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            (
                SandboxContentKind::Image,
                FileLayout::Image {
                    mime: "image/svg+xml",
                },
                Some(text),
            )
        }
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" => {
            let mime = mime_for_extension(&extension);
            (
                SandboxContentKind::Image,
                FileLayout::Image { mime },
                Some(data_url(mime, bytes)),
            )
        }
        _ => {
            if let Ok(text) = std::str::from_utf8(bytes) {
                (
                    SandboxContentKind::Markdown,
                    FileLayout::Text,
                    Some(text.to_string()),
                )
            } else {
                let mime = "application/octet-stream";
                (
                    SandboxContentKind::Image,
                    FileLayout::Image { mime },
                    Some(data_url(mime, bytes)),
                )
            }
        }
    }
}

fn render_wrapper_html(
    layout: FileLayout,
    bytes: &[u8],
    overlay: bool,
    inline_embed: bool,
    nonce: &str,
) -> String {
    let body = match layout {
        FileLayout::Markdown => {
            let text = String::from_utf8_lossy(bytes);
            markdown_to_html(&text)
        }
        FileLayout::Text => {
            let text = String::from_utf8_lossy(bytes);
            format!("<pre>{}</pre>", escape_html(&text))
        }
        FileLayout::Image { mime } => {
            let data = base64_encode(bytes);
            format!(
                "<div class=\"image-wrap\"><img alt=\"artifact\" src=\"data:{mime};base64,{data}\"></div>"
            )
        }
        FileLayout::Html => String::from_utf8_lossy(bytes).into_owned(),
    };
    let style = if inline_embed {
        EMBED_WRAPPER_STYLE
    } else {
        BASE_STYLE
    };
    let html = format!(
        "<!doctype html><html data-pt-theme><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>{style}</style></head><body>{body}</body></html>"
    );
    decorate_html(&html, overlay, inline_embed, nonce)
}

fn decorate_html(html: &str, overlay: bool, inline_embed: bool, nonce: &str) -> String {
    use lol_html::{element, html_content::ContentType::Html, rewrite_str, RewriteStrSettings};
    let script = SANDBOX_BRIDGE_SCRIPT
        .replace("__INLINE__", &inline_embed.to_string())
        .replace("__OVERLAY__", &overlay.to_string())
        .replace("__NONCE__", &serde_json::to_string(nonce).unwrap());
    let mut payload = format!(r#"<style id="__pt_theme_vars">{THEME_VARS_STYLE}</style><script id="__pt_theme_bridge">{script}</script>"#);
    if inline_embed {
        payload.push_str(&format!("<style data-pt-embed-reset>{EMBED_FLUSH_STYLE}</style>"));
    }
    let mut injected = false;
    let result = rewrite_str(html, RewriteStrSettings {
        element_content_handlers: vec![element!("*", |el| {
            let tag = el.tag_name();
            // The first real element after <html> can also start an implicit head.
            if !injected && tag != "html" {
                if tag == "head" {
                    el.prepend(&payload, Html);
                } else {
                    el.before(&payload, Html);
                }
                injected = true;
            }
            if tag == "meta" && el.get_attribute("http-equiv").is_some_and(|v| v.trim().eq_ignore_ascii_case("refresh")) {
                el.set_attribute("http-equiv", "blocked")?;
            }
            if el.get_attribute("shadowrootmode").is_some_and(|v| v.eq_ignore_ascii_case("closed")) {
                el.set_attribute("shadowrootmode", "open")?;
            }
            if tag == "script" {
                if let Some(path) = el.get_attribute("src").as_deref().and_then(runtime_path) {
                    el.set_attribute("src", path)?;
                    for attr in ["crossorigin", "integrity", "async", "defer"] {
                        el.remove_attribute(attr);
                    }
                    if path == PLAY_PATH {
                        el.after("<script>tailwind.config = { darkMode: 'class' };</script>", Html);
                    }
                }
            }
            Ok(())
        })],
        ..RewriteStrSettings::default()
    });
    match result {
        Ok(out) if injected => out,
        Ok(out) => format!("{payload}{out}"),
        Err(_) => format!("{payload}<p>Unable to parse artifact HTML.</p>"),
    }
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn inline_markdown(text: &str) -> String {
    let chars = text.chars().collect::<Vec<_>>();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '`' {
            if let Some(offset) = chars[index + 1..].iter().position(|ch| *ch == '`') {
                let inner = chars[index + 1..index + 1 + offset]
                    .iter()
                    .collect::<String>();
                out.push_str("<code>");
                out.push_str(&escape_html(&inner));
                out.push_str("</code>");
                index += offset + 2;
                continue;
            }
        }
        if index + 1 < chars.len() && chars[index] == '*' && chars[index + 1] == '*' {
            if let Some(offset) = find_double_star(&chars[index + 2..]) {
                let inner = chars[index + 2..index + 2 + offset]
                    .iter()
                    .collect::<String>();
                out.push_str("<strong>");
                out.push_str(&inline_markdown(&inner));
                out.push_str("</strong>");
                index += offset + 4;
                continue;
            }
        }
        push_escaped_char(&mut out, chars[index]);
        index += 1;
    }
    out
}

fn find_double_star(chars: &[char]) -> Option<usize> {
    let mut index = 0;
    while index + 1 < chars.len() {
        if chars[index] == '*' && chars[index + 1] == '*' {
            return Some(index);
        }
        index += 1;
    }
    None
}

fn push_escaped_char(out: &mut String, ch: char) {
    match ch {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        '\'' => out.push_str("&#39;"),
        other => out.push(other),
    }
}

fn heading_level(line: &str) -> Option<usize> {
    let hashes = line.chars().take_while(|ch| *ch == '#').count();
    if (1..=6).contains(&hashes) {
        let rest = &line[hashes..];
        if rest.starts_with(' ') {
            return Some(hashes);
        }
    }
    None
}

fn markdown_to_html(text: &str) -> String {
    let mut out = String::new();
    let mut in_code = false;
    let mut code = String::new();
    let mut list_open = false;
    let mut paragraph: Vec<String> = Vec::new();

    let flush_paragraph = |out: &mut String, paragraph: &mut Vec<String>| {
        if !paragraph.is_empty() {
            out.push_str("<p>");
            out.push_str(&inline_markdown(&paragraph.join(" ")));
            out.push_str("</p>\n");
            paragraph.clear();
        }
    };
    let close_list = |out: &mut String, list_open: &mut bool| {
        if *list_open {
            out.push_str("</ul>\n");
            *list_open = false;
        }
    };

    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            if in_code {
                out.push_str("<pre><code>");
                out.push_str(&escape_html(&code));
                out.push_str("</code></pre>\n");
                code.clear();
                in_code = false;
            } else {
                flush_paragraph(&mut out, &mut paragraph);
                close_list(&mut out, &mut list_open);
                in_code = true;
            }
            continue;
        }
        if in_code {
            code.push_str(line);
            code.push('\n');
            continue;
        }
        if trimmed.is_empty() {
            flush_paragraph(&mut out, &mut paragraph);
            close_list(&mut out, &mut list_open);
            continue;
        }
        if let Some(level) = heading_level(trimmed) {
            flush_paragraph(&mut out, &mut paragraph);
            close_list(&mut out, &mut list_open);
            let heading = trimmed[level..].trim();
            out.push_str(&format!(
                "<h{level}>{}</h{level}>\n",
                inline_markdown(heading)
            ));
            continue;
        }
        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            flush_paragraph(&mut out, &mut paragraph);
            if !list_open {
                out.push_str("<ul>\n");
                list_open = true;
            }
            out.push_str("<li>");
            out.push_str(&inline_markdown(item));
            out.push_str("</li>\n");
            continue;
        }
        close_list(&mut out, &mut list_open);
        paragraph.push(line.trim().to_string());
    }
    if in_code {
        out.push_str("<pre><code>");
        out.push_str(&escape_html(&code));
        out.push_str("</code></pre>\n");
    }
    flush_paragraph(&mut out, &mut paragraph);
    close_list(&mut out, &mut list_open);
    out
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", base64_encode(bytes))
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = *chunk.get(1).unwrap_or(&0);
        let third = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(first >> 2) as usize] as char);
        out.push(TABLE[(((first & 0x03) << 4) | (second >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((second & 0x0f) << 2) | (third >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(third & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn mime_for_path(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    mime_for_extension(&extension)
}

fn mime_for_extension(extension: &str) -> &'static str {
    match extension {
        "html" | "htm" | "xhtml" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "application/javascript",
        "json" => "application/json",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "txt" | "log" | "md" | "mmd" | "rs" | "ts" | "tsx" | "jsx" | "py" | "sh" => "text/plain",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn parse_query(raw: Option<&str>) -> Vec<(String, String)> {
    raw.map(|query| {
        query
            .split('&')
            .filter(|pair| !pair.is_empty())
            .map(|pair| {
                let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                (percent_decode(key), percent_decode(value))
            })
            .collect()
    })
    .unwrap_or_default()
}

pub(crate) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                if let (Some(high), Some(low)) =
                    (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
                {
                    out.push((high << 4) | low);
                    index += 3;
                } else {
                    out.push(bytes[index]);
                    index += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("pt-sandbox-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp test dir");
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn spawn_test_sandbox() -> (String, SandboxState, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = SandboxState::new(port);
        let ctx = SandboxContext {
            tickets: state.tickets(),
            core: Weak::new(),
        };
        let handle = tokio::spawn(serve(listener, None, ctx));
        (format!("http://127.0.0.1:{port}"), state, handle)
    }

    fn html_ticket(policy: ArtifactPolicy, overlay: bool) -> TicketState {
        TicketState {
            frame_nonce: "nonce-test".to_string(),
            enable_pointing_overlay: overlay,
            inline_embed: false,
            target: TicketTarget::File {
                payload: FilePayload::Local(policy),
                layout: FileLayout::Html,
            },
        }
    }

    fn assert_security_headers(headers: &reqwest::header::HeaderMap) {
        let csp = headers
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("CSP header");
        for directive in [
            "default-src 'none'",
            "connect-src 'none'",
            "form-action 'none'",
            "object-src 'none'",
            "base-uri 'none'",
        ] {
            assert!(csp.contains(directive), "missing {directive} in {csp}");
        }
        assert_eq!(headers.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
        assert_eq!(headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(headers.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
    }

    #[tokio::test]
    async fn tailwind_scripts_load_only_from_the_sandbox() {
        let (base, state, task) = spawn_test_sandbox().await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for (src, path, script) in [
            (
                "https://cdn.tailwindcss.com/3.4.17?plugins=forms",
                PLAY_PATH,
                include_str!("../vendor/tailwind/play-3.4.17.js"),
            ),
            (
                "https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4",
                BROWSER_PATH,
                include_str!("../vendor/tailwind/browser-4.3.5.js"),
            ),
        ] {
            let html =
                format!("<head><SCRIPT defer src='{src}'></SCRIPT></head><body>brief</body>");
            state.insert(
                "brief".into(),
                TicketState {
                    frame_nonce: "nonce".into(),
                    enable_pointing_overlay: true,
                    inline_embed: false,
                    target: TicketTarget::File {
                        payload: FilePayload::InMemory {
                            bytes: html.into_bytes(),
                        },
                        layout: FileLayout::Html,
                    },
                },
            );
            let response = client
                .get(format!("{base}/sandbox/brief/index.html"))
                .send()
                .await
                .unwrap();
            assert_security_headers(response.headers());
            assert_eq!(response.headers()[header::CONTENT_SECURITY_POLICY], FILE_CSP);
            let body = response.text().await.unwrap();
            assert!(!body.contains(src));
            assert!(body.contains(path));
            assert!(body.contains("__pt_theme_bridge"));
            assert!(body.contains("pt_sandbox_point"));
            let runtime = client.get(format!("{base}{path}")).send().await.unwrap();
            assert_security_headers(runtime.headers());
            assert_eq!(
                runtime.headers()[header::CONTENT_TYPE],
                "application/javascript"
            );
            assert_eq!(runtime.text().await.unwrap(), script);
        }
        task.abort();
    }

    #[test]
    fn tailwind_rewrite_requires_a_known_package_and_host() {
        for url in [
            "https://cdn.tailwindcss.com.evil.example",
            "https://cdn.tailwindcss.com3",
            "https://cdn.jsdelivr.net/npm/@tailwindcss/browser-extra",
            "https://unpkg.com/@tailwindcss/browser@4/other.js",
        ] {
            assert_eq!(runtime_path(url), None);
        }
    }

    #[tokio::test]
    async fn containment_allows_repo_workspace_and_scratch_with_fresh_reads() {
        let tmp = TestDir::new();
        let project = tmp.path().join("project");
        let ws_a = project.join(".workspaces/a");
        let sessions_v1 = tmp.path().join("data/sessions-v1");
        let scratch = sessions_v1.join("sid-1/scratch");
        let state_dir = tmp.path().join("state");
        for dir in [&ws_a, &scratch, &state_dir] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let root_html = project.join("artifact.html");
        let ws_html = ws_a.join("artifact.html");
        let scratch_html = scratch.join("report.html");
        std::fs::write(&root_html, "<html><body><h1>Root v1</h1></body></html>").unwrap();
        std::fs::write(&ws_html, "<html><body><h1>Workspace A</h1></body></html>").unwrap();
        std::fs::write(ws_a.join("style.css"), "body { color: #111; }").unwrap();
        std::fs::write(&scratch_html, "<html><body><h1>Scratch</h1></body></html>").unwrap();

        let c_project = std::fs::canonicalize(&project).unwrap();
        let c_ws_a = std::fs::canonicalize(&ws_a).unwrap();
        let c_scratch = std::fs::canonicalize(&scratch).unwrap();
        let deny = vec![
            std::fs::canonicalize(&state_dir).unwrap(),
            std::fs::canonicalize(&sessions_v1).unwrap(),
        ];
        let main_roots = vec![c_project.clone(), c_scratch.clone()];
        let mk = |path, sub_root, overlay| {
            html_ticket(
                ArtifactPolicy {
                    path,
                    main_roots: main_roots.clone(),
                    subasset_roots: vec![sub_root],
                    deny_prefixes: deny.clone(),
                    scratch_root: Some(c_scratch.clone()),
                },
                overlay,
            )
        };

        let (base, state, handle) = spawn_test_sandbox().await;
        state.insert("t-root".into(), mk(root_html.clone(), c_project, true));
        state.insert("t-ws".into(), mk(ws_html, c_ws_a, true));
        state.insert("t-scratch".into(), mk(scratch_html, c_scratch.clone(), false));

        let client = reqwest::Client::new();

        // 1. Repo root artifact + CSP/security headers + pointing script injection
        let res = client.get(format!("{base}/sandbox/t-root/index.html")).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_security_headers(res.headers());
        let body = res.text().await.unwrap();
        assert!(body.contains("Root v1") && body.contains("pt_sandbox_point"));

        // 2. Editing on disk reflects immediately on next fetch
        std::fs::write(&root_html, "<html><body><h1>Root v2</h1></body></html>").unwrap();
        let body2 = client.get(format!("{base}/sandbox/t-root/index.html")).send().await.unwrap().text().await.unwrap();
        assert!(body2.contains("Root v2"));

        // 3. .workspaces/a artifact and relative subasset
        let ws_res = client.get(format!("{base}/sandbox/t-ws/index.html")).send().await.unwrap();
        assert_eq!(ws_res.status(), StatusCode::OK);
        assert_security_headers(ws_res.headers());
        assert!(ws_res.text().await.unwrap().contains("Workspace A"));

        let css_res = client.get(format!("{base}/sandbox/t-ws/style.css")).send().await.unwrap();
        assert_eq!(css_res.status(), StatusCode::OK);
        assert_security_headers(css_res.headers());
        assert!(css_res.text().await.unwrap().contains("color: #111"));

        // 4. Scratch artifact allowed even though sessions-v1 is in deny_prefixes
        let sc_res = client.get(format!("{base}/sandbox/t-scratch/index.html")).send().await.unwrap();
        assert_eq!(sc_res.status(), StatusCode::OK);
        assert_security_headers(sc_res.headers());
        let sc_body = sc_res.text().await.unwrap();
        assert!(sc_body.contains("Scratch") && sc_body.contains("overlay=false"));

        for name in ["artifact.html", "large.css"] {
            std::fs::File::create(project.join(name)).unwrap()
                .set_len(MAX_ARTIFACT_BYTES as u64 + 1).unwrap();
        }
        for name in ["index.html", "large.css"] {
            let response = client.get(format!("{base}/sandbox/t-root/{name}")).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        }

        handle.abort();
    }

    #[tokio::test]
    async fn containment_rejects_traversal_symlinks_outside_roots_and_credentials() {
        let tmp = TestDir::new();
        let project = tmp.path().join("project");
        let ws_a = project.join(".workspaces/a");
        let sessions_v1 = tmp.path().join("data/sessions-v1");
        let scratch = sessions_v1.join("sid-1/scratch");
        let other_session = sessions_v1.join("sid-2");
        let state_dir = tmp.path().join("state");
        let outside = tmp.path().join("outside");
        for dir in [&ws_a, &scratch, &other_session, &state_dir, &outside] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let outside_html = outside.join("secret.html");
        let outside_txt = outside.join("secret.txt");
        std::fs::write(&outside_html, "<html><body>TOP SECRET</body></html>").unwrap();
        std::fs::write(&outside_txt, "SECRET_TOKEN").unwrap();
        std::fs::write(project.join("root-secret.txt"), "ROOT_ONLY").unwrap();
        std::fs::write(project.join("credential.json"), r#"{"token":"x"}"#).unwrap();
        std::fs::write(other_session.join("log.jsonl"), "{}\n").unwrap();

        let ws_html = ws_a.join("artifact.html");
        std::fs::write(&ws_html, "<html><body>ok</body></html>").unwrap();

        // Symlinks attempting to escape allowed roots
        let root_escape_link = project.join("escape.html");
        symlink(&outside_html, &root_escape_link).unwrap();
        let ws_escape_link = ws_a.join("escape.html");
        symlink(&outside_html, &ws_escape_link).unwrap();
        symlink(&outside_txt, ws_a.join("leak.txt")).unwrap();

        let c_project = std::fs::canonicalize(&project).unwrap();
        let c_ws_a = std::fs::canonicalize(&ws_a).unwrap();
        let c_scratch = std::fs::canonicalize(&scratch).unwrap();
        let deny = vec![
            std::fs::canonicalize(&state_dir).unwrap(),
            std::fs::canonicalize(&sessions_v1).unwrap(),
        ];
        let main_roots = vec![c_project.clone(), c_scratch.clone()];
        let mk_policy = |path, sub_root| ArtifactPolicy {
            path,
            main_roots: main_roots.clone(),
            subasset_roots: vec![sub_root],
            deny_prefixes: deny.clone(),
            scratch_root: Some(c_scratch.clone()),
        };

        let ws_policy = mk_policy(ws_html, c_ws_a.clone());
        assert!(matches!(
            resolve_subasset(&ws_policy, "../../root-secret.txt"),
            Err(SubassetError::Denied)
        ));
        assert!(matches!(
            resolve_subasset(&ws_policy, "..\\..\\root-secret.txt"),
            Err(SubassetError::Denied)
        ));

        let (base, state, handle) = spawn_test_sandbox().await;
        state.insert("t-ws".into(), html_ticket(ws_policy, true));
        state.insert("t-root-symlink".into(), html_ticket(mk_policy(root_escape_link, c_project.clone()), true));
        state.insert("t-ws-symlink".into(), html_ticket(mk_policy(ws_escape_link, c_ws_a), true));
        state.insert("t-outside".into(), html_ticket(mk_policy(outside_html, c_project.clone()), true));
        state.insert("t-other-session".into(), html_ticket(mk_policy(other_session.join("log.jsonl"), c_project.clone()), true));
        state.insert("t-cred".into(), html_ticket(mk_policy(project.join("credential.json"), c_project), true));

        let client = reqwest::Client::new();

        // Encoded traversal (`..%2f`) and symlink subasset escape must be 403 Forbidden
        for sub in ["..%2f..%2froot-secret.txt", "leak.txt"] {
            let res = client.get(format!("{base}/sandbox/t-ws/{sub}")).send().await.unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "expected 403 for {sub}");
            assert_security_headers(res.headers());
        }

        // Main file symlink escapes, outside root, other session, and credential.json must all be 403
        for ticket in ["t-root-symlink", "t-ws-symlink", "t-outside", "t-other-session", "t-cred"] {
            let res = client.get(format!("{base}/sandbox/{ticket}/index.html")).send().await.unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "expected 403 for {ticket}");
            assert_security_headers(res.headers());
        }

        // Unknown ticket must be 404 with security headers
        let unknown = client.get(format!("{base}/sandbox/no-such-ticket/index.html")).send().await.unwrap();
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
        assert_security_headers(unknown.headers());

        handle.abort();
    }
    #[test]
    fn base_style_is_theme_aware_and_theme_vars_cover_generative_ui_tokens() {
        assert!(!BASE_STYLE.contains("#fcfaf5"));
        assert!(!BASE_STYLE.contains("#302f2a"));
        assert!(!BASE_STYLE.contains("#eceae3"));
        assert!(BASE_STYLE.contains("var(--background)"));
        assert!(BASE_STYLE.contains("var(--foreground)"));
        assert!(BASE_STYLE.contains("var(--card)"));
        assert!(BASE_STYLE.contains("var(--card-border)"));
        assert!(BASE_STYLE.contains("var(--code-foreground)"));

        let required_vars = [
            "--background",
            "--content",
            "--card",
            "--sidebar",
            "--card-border",
            "--border",
            "--foreground",
            "--muted-foreground",
            "--placeholder",
            "--code-foreground",
            "--primary",
            "--primary-foreground",
            "--secondary",
            "--secondary-foreground",
            "--accent",
            "--link",
            "--success",
            "--warning",
            "--error",
            "--chart-1",
            "--chart-2",
            "--chart-3",
            "--chart-4",
            "--chart-5",
            "--chart-6",
        ];
        let (dark_block, light_block) = THEME_VARS_STYLE
            .split_once(":root.light{")
            .expect("theme vars style must define :root and :root.light");
        for var in required_vars {
            assert!(dark_block.contains(var), "missing {var} in dark :root");
            assert!(light_block.contains(var), "missing {var} in :root.light");
        }
    }

    #[test]
    fn bridge_ignores_comments_and_quoted_tag_delimiters() {
        for prefix in [r#"<!-- <head> --><head>"#, r#"<head data-label="a > b">"#] {
            let out = decorate_html(&format!("{prefix}</head>"), false, false, "n");
            assert!(out.starts_with(&format!("{prefix}<style")));
            assert!(!out.contains("color-scheme:dark"));
        }
    }

    #[test]
    fn hardens_markup_and_rewrites_only_known_tailwind_urls() {
        let out = decorate_html(r#"<meta http-equiv="Refresh"><template shadowrootmode="closed"></template><script src="https://www.gstatic.com/antigravity/v1/tailwindcss.min.js"></script>"#, false, false, "n");
        assert!(out.contains("http-equiv=\"blocked\""));
        assert!(out.contains("shadowrootmode=\"open\""));
        assert!(out.contains(PLAY_PATH) && out.contains("darkMode: 'class'"));
        assert_eq!(runtime_path("https://www.gstatic.com.evil/antigravity/v1/tailwindcss.min.js"), None);
    }

    #[test]
    fn bridge_places_vars_and_nonce_script_across_html_shapes() {
        let with_head = "<!doctype html><html><head><style>body{background:var(--background)}</style></head><body><header>Hi</header></body></html>";
        let out = decorate_html(with_head, false, false, "nonce-123");
        let style_pos = out.find("id=\"__pt_theme_vars\"").expect("theme vars style");
        let script_pos = out.find("id=\"__pt_theme_bridge\"").expect("theme bridge script");
        let author_style_pos = out.find("body{background:var(--background)}").expect("author style");
        assert!(style_pos < script_pos && script_pos < author_style_pos);
        assert!(out.contains("\"nonce-123\""));
        assert!(out.contains("pt_theme"));
        assert!(out.contains("classList.toggle(\"light\""));
        assert!(out.contains("new CustomEvent(\"themechange\""));
        assert!(out.contains("pt_sandbox_ready"));

        // Must not mistake <header> for <head>
        let with_header_only = "<html><body><header>Banner</header><p>Body</p></body></html>";
        let out_header = decorate_html(with_header_only, false, false, "n2");
        assert!(out_header.starts_with("<html><style id=\"__pt_theme_vars\""));
        assert!(out_header.contains("<header>Banner</header>"));

        // Bare fragment without <html> or <head>
        let fragment = "<div>Fragment</div>";
        let out_frag = decorate_html(fragment, false, false, "n3");
        assert!(out_frag.starts_with("<style id=\"__pt_theme_vars\""));
        assert!(out_frag.ends_with("<div>Fragment</div>"));
    }

    #[test]
    fn wrapper_html_includes_theme_bridge_and_theme_aware_base_style() {
        let html = render_wrapper_html(
            FileLayout::Markdown,
            b"# Title\n\nSome `code`.",
            false,
            false,
            "n-md",
        );
        assert!(html.contains("id=\"__pt_theme_vars\""));
        assert!(html.contains("id=\"__pt_theme_bridge\""));
        assert!(html.contains("var(--background)"));
        assert!(html.contains("<h1>Title</h1>"));
        assert!(html.contains("overlay=false"));
    }

    #[tokio::test]
    async fn inline_embed_injects_flush_transparent_style_and_nonce_resize_observer() {
        let tmp = TestDir::new();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let widget_html = project.join("widget.html");
        std::fs::write(
            &widget_html,
            "<!doctype html><html><head><style>.card{padding:8px}</style></head><body><div class=\"card\">Hi</div></body></html>",
        )
        .unwrap();

        let c_project = std::fs::canonicalize(&project).unwrap();
        let policy = ArtifactPolicy {
            path: widget_html,
            main_roots: vec![c_project.clone()],
            subasset_roots: vec![c_project],
            deny_prefixes: Vec::new(),
            scratch_root: None,
        };

        let (base, state, handle) = spawn_test_sandbox().await;
        state.insert(
            "t-embed".into(),
            TicketState {
                frame_nonce: "nonce-embed-42".to_string(),
                enable_pointing_overlay: true,
                inline_embed: true,
                target: TicketTarget::File {
                    payload: FilePayload::Local(policy.clone()),
                    layout: FileLayout::Html,
                },
            },
        );
        state.insert("t-normal".into(), html_ticket(policy, true));

        let client = reqwest::Client::new();
        let res = client
            .get(format!("{base}/sandbox/t-embed/index.html"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_security_headers(res.headers());
        let body = res.text().await.unwrap();
        let reset_idx = body.find("data-pt-embed-reset").expect("flush reset style");
        let author_idx = body.find(".card{padding:8px}").expect("author style");
        assert!(
            reset_idx < author_idx,
            "flush reset style must precede author styles"
        );
        assert!(body.contains("background:transparent"));
        assert!(body.contains("pt_sandbox_resize"));
        assert!(body.contains("ResizeObserver"));
        assert!(body.contains("\"nonce-embed-42\""));

        let normal_body = client
            .get(format!("{base}/sandbox/t-normal/index.html"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!normal_body.contains("data-pt-embed-reset"));
        assert!(normal_body.contains("inline=false"));

        handle.abort();
    }

    #[tokio::test]
    async fn tickets_revoke_expire_and_stay_bounded() {
        let (base, state, handle) = spawn_test_sandbox().await;
        let mk = |html: &str| TicketState {
            frame_nonce: "n".into(),
            enable_pointing_overlay: false,
            inline_embed: false,
            target: TicketTarget::File {
                payload: FilePayload::InMemory {
                    bytes: html.as_bytes().to_vec(),
                },
                layout: FileLayout::Html,
            },
        };

        // Revocation by URL removes ticket immediately
        state.insert("t-revoke".into(), mk("<p>live</p>"));
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("{base}/sandbox/t-revoke/index.html");
        assert_eq!(client.get(&url).send().await.unwrap().status(), StatusCode::OK);
        assert!(state.revoke_by_url(&url));
        assert!(!state.revoke_by_url(&url));
        assert_eq!(client.get(&url).send().await.unwrap().status(), StatusCode::NOT_FOUND);

        // Abandoned tickets expire after TICKET_TTL
        let stale = Instant::now() - TICKET_TTL - Duration::from_secs(1);
        state.insert_at("t-expired".into(), mk("<p>old</p>"), stale);
        let exp_url = format!("{base}/sandbox/t-expired/index.html");
        assert_eq!(
            client.get(&exp_url).send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );

        // Hard cap evicts oldest entries so ticket map stays bounded
        let base_time = Instant::now();
        for i in 0..(MAX_TICKETS + 5) {
            state.insert_at(
                format!("t-{i}"),
                mk("<p>bounded</p>"),
                base_time + Duration::from_millis(i as u64),
            );
        }
        let tickets = state.tickets();
        let map = tickets.read().unwrap();
        assert_eq!(map.len(), MAX_TICKETS);
        assert!(!map.contains_key("t-0"));
        assert!(map.contains_key(&format!("t-{}", MAX_TICKETS + 4)));

        handle.abort();
    }

    #[test]
    fn sandbox_bridge_uses_dynamic_keymap_sync_without_hardcoded_chord_tables() {
        for forbidden in [
            "closeTab",
            "primaryOnlyActions",
            "primaryShiftActions",
            "primaryAltActions",
            "KeyK",
            "KeyL",
            "KeyB",
        ] {
            assert!(
                !SANDBOX_BRIDGE_SCRIPT.contains(forbidden),
                "sandbox bridge must not contain hardcoded chord table or mutating action {forbidden}"
            );
        }
        for required in [
            "\"pt_keymap_sync\"",
            "\"pt_sandbox_action\"",
            "\"escape\"",
            "e.isTrusted",
            "Object.create(null)",
        ] {
            assert!(
                SANDBOX_BRIDGE_SCRIPT.contains(required),
                "sandbox bridge should retain dynamic keymap / safety guard {required}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_file_payload_enforces_containment_cap_caches_and_serves_binary_subassets() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicUsize, Ordering};

        use pt_fleet::{BoxFuture, FleetError, SshOutput, SshRunner, TunnelStream};
        use pt_host::{
            read_frame, resolve_artifact_policy, write_ready_marker, ArtifactPolicyError,
            ArtifactResolutionRequest, ControlRequest, ControlResponse, Frame, FrameKind,
            FrameWriter, HelperClient, HelperWireError, StreamHub, BULK_CHUNK_BYTES,
            DEFAULT_STREAM_WINDOW_BYTES, HELPER_PROTOCOL_VERSION, MAX_FRAME_BYTES,
        };

        struct DummySshRunner;
        impl SshRunner for DummySshRunner {
            fn run_command<'a>(
                &'a self,
                _alias: &'a str,
                _command: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                Box::pin(async { Err(FleetError::Ssh("unused".into())) })
            }
            fn open_tunnel<'a>(
                &'a self,
                _alias: &'a str,
                _port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                Box::pin(async { Err(FleetError::Ssh("unused".into())) })
            }
        }

        let root = std::env::temp_dir().join(format!(
            "pt-remote-sandbox-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let project = root.join("project");
        let data_dir = root.join("data");
        let session_dir = data_dir.join("sessions-v1/s1");
        let scratch_dir = session_dir.join("scratch");
        let other_session_scratch = data_dir.join("sessions-v1/s2/scratch");
        for d in [&project, &scratch_dir, &other_session_scratch] {
            std::fs::create_dir_all(d).unwrap();
        }

        let html_bytes = b"<html><body><img src=\"chart.png\"></body></html>".to_vec();
        let png_bytes = vec![
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF, 0x80, 0x42,
        ];
        std::fs::write(scratch_dir.join("index.html"), &html_bytes).unwrap();
        std::fs::write(scratch_dir.join("chart.png"), &png_bytes).unwrap();
        std::fs::write(scratch_dir.join("credential.json"), "{\"secret\":true}").unwrap();
        std::fs::write(other_session_scratch.join("secret.txt"), "cross-session").unwrap();
        symlink(
            other_session_scratch.join("secret.txt"),
            scratch_dir.join("cross.txt"),
        )
        .unwrap();
        let huge = std::fs::File::create(scratch_dir.join("huge.bin")).unwrap();
        huge.set_len((MAX_ARTIFACT_BYTES + 1) as u64).unwrap();

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);
        let subasset_rpc_calls = Arc::new(AtomicUsize::new(0));
        let rpc_calls_server = Arc::clone(&subasset_rpc_calls);

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                if let ControlRequest::ArtifactReadSubasset {
                    stream_id,
                    project_path,
                    session_dir,
                    session_id,
                    data_path,
                    artifact_path,
                    subasset_rel_path,
                    ..
                } = req
                {
                    rpc_calls_server.fetch_add(1, Ordering::SeqCst);
                        let d_dir = PathBuf::from(data_path.unwrap());
                        let s_dir = PathBuf::from(session_dir.unwrap());
                        let res = resolve_artifact_policy(&ArtifactResolutionRequest {
                            project_path: &project_path,
                            declared_cwds: &[],
                            session_dir: Some(&s_dir),
                            session_id: &session_id,
                            data_dir: &d_dir,
                            deny_dirs: &[],
                            raw_path: &artifact_path,
                        });
                        let meta = match res {
                            Ok(m) => m,
                            Err(ArtifactPolicyError::AccessDenied(message)) => {
                                let _ = writer
                                    .send_high(
                                        Frame::json(
                                            FrameKind::ControlError,
                                            frame.id,
                                            &HelperWireError::PathOutsideRoot { message },
                                        )
                                        .unwrap(),
                                    )
                                    .await;
                                continue;
                            }
                            Err(e) => {
                                let _ = writer
                                    .send_high(
                                        Frame::json(
                                            FrameKind::ControlError,
                                            frame.id,
                                            &HelperWireError::NotFound {
                                                message: e.to_string(),
                                            },
                                        )
                                        .unwrap(),
                                    )
                                    .await;
                                continue;
                            }
                        };
                        let target = match resolve_subasset(&meta.policy, &subasset_rel_path) {
                            Ok(p) => p,
                            Err(SubassetError::Denied) => {
                                let _ = writer
                                    .send_high(
                                        Frame::json(
                                            FrameKind::ControlError,
                                            frame.id,
                                            &HelperWireError::PathOutsideRoot {
                                                message: "denied".into(),
                                            },
                                        )
                                        .unwrap(),
                                    )
                                    .await;
                                continue;
                            }
                            Err(SubassetError::Missing) => {
                                let _ = writer
                                    .send_high(
                                        Frame::json(
                                            FrameKind::ControlError,
                                            frame.id,
                                            &HelperWireError::NotFound {
                                                message: "missing".into(),
                                            },
                                        )
                                        .unwrap(),
                                    )
                                    .await;
                                continue;
                            }
                        };
                        let file_len = std::fs::metadata(&target).unwrap().len();
                        if file_len > MAX_ARTIFACT_BYTES as u64 {
                            let _ = writer
                                .send_high(
                                    Frame::json(
                                        FrameKind::ControlError,
                                        frame.id,
                                        &HelperWireError::FileTooLarge {
                                            size: file_len,
                                            max_bytes: MAX_ARTIFACT_BYTES as u64,
                                            message: "too large".into(),
                                        },
                                    )
                                    .unwrap(),
                                )
                                .await;
                            continue;
                        }
                        let bytes = std::fs::read(&target).unwrap();
                        let mut sender = writer
                            .open_outbound_stream(
                                stream_id,
                                DEFAULT_STREAM_WINDOW_BYTES,
                                BULK_CHUNK_BYTES,
                            )
                            .unwrap();
                        let _ = writer
                            .send_high(
                                Frame::json(
                                    FrameKind::ControlResponse,
                                    frame.id,
                                    &ControlResponse::ArtifactStreamStarted {
                                        stream_id,
                                        initial_window: DEFAULT_STREAM_WINDOW_BYTES,
                                        resolved_path: meta
                                            .policy
                                            .path
                                            .to_string_lossy()
                                            .into_owned(),
                                        project_rel_path: meta.project_rel_path,
                                        is_scratch: meta.is_scratch,
                                    },
                                )
                                .unwrap(),
                            )
                            .await;
                        sender.send_bytes(&bytes).await.unwrap();
                        sender.finish(Vec::new()).unwrap();
                }
            }
        });

        let helper_client = HelperClient::connect(client_read, client_write)
            .await
            .unwrap();
        let helpers = Arc::new(HelperManager::new(
            Arc::new(DummySshRunner),
            StreamHub::new(),
        ));
        let cfg = SshHostConfig {
            alias: "devbox".to_string(),
            polytoken_bin: None,
            data_path: None,
            config_path: None,
        };
        helpers
            .register_client("ssh:devbox", helper_client, None, Some(cfg.clone()))
            .await;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = SandboxState::new(port);
        let base = format!("http://127.0.0.1:{port}");
        let ctx = SandboxContext {
            tickets: state.tickets(),
            core: Weak::new(),
        };
        let server_handle = tokio::spawn(serve(listener, None, ctx));

        let payload = FilePayload::Remote(RemoteArtifactPayload::new(
            Arc::clone(&helpers),
            "ssh:devbox".to_string(),
            Some(cfg),
            project.to_string_lossy().into_owned(),
            Vec::new(),
            Some(session_dir.to_string_lossy().into_owned()),
            "s1".to_string(),
            Some(data_dir.to_string_lossy().into_owned()),
            "scratch/index.html".to_string(),
            html_bytes,
        ));
        state.insert(
            "t-remote".to_string(),
            TicketState {
                frame_nonce: "nonce-remote".to_string(),
                enable_pointing_overlay: false,
                inline_embed: false,
                target: TicketTarget::File {
                    payload,
                    layout: FileLayout::Html,
                },
            },
        );

        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Main HTML document served with FILE_CSP isolation.
        let index_resp = http
            .get(format!("{base}/sandbox/t-remote/index.html"))
            .send()
            .await
            .unwrap();
        assert_eq!(index_resp.status(), StatusCode::OK);
        assert_eq!(
            index_resp
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some(FILE_CSP)
        );

        // 2. Binary PNG subasset round-trip + cache hit on second fetch.
        let png_resp = http
            .get(format!("{base}/sandbox/t-remote/chart.png"))
            .send()
            .await
            .unwrap();
        assert_eq!(png_resp.status(), StatusCode::OK);
        assert_eq!(
            png_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("image/png")
        );
        assert_eq!(png_resp.bytes().await.unwrap().as_ref(), png_bytes.as_slice());
        assert_eq!(subasset_rpc_calls.load(Ordering::SeqCst), 1);

        let png_resp_cached = http
            .get(format!("{base}/sandbox/t-remote/chart.png"))
            .send()
            .await
            .unwrap();
        assert_eq!(png_resp_cached.status(), StatusCode::OK);
        assert_eq!(
            png_resp_cached.bytes().await.unwrap().as_ref(),
            png_bytes.as_slice()
        );
        assert_eq!(
            subasset_rpc_calls.load(Ordering::SeqCst),
            1,
            "second fetch should be served from bounded subasset cache"
        );

        // 3. credential.json denied (403) without even hitting helper RPC.
        let cred_resp = http
            .get(format!("{base}/sandbox/t-remote/credential.json"))
            .send()
            .await
            .unwrap();
        assert_eq!(cred_resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(subasset_rpc_calls.load(Ordering::SeqCst), 1);

        // 4. Cross-session symlink denied (403).
        let cross_resp = http
            .get(format!("{base}/sandbox/t-remote/cross.txt"))
            .send()
            .await
            .unwrap();
        assert_eq!(cross_resp.status(), StatusCode::FORBIDDEN);

        // 5. >16 MiB subasset rejected (413).
        let huge_resp = http
            .get(format!("{base}/sandbox/t-remote/huge.bin"))
            .send()
            .await
            .unwrap();
        assert_eq!(huge_resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        server_handle.abort();
        server_task.abort();
        helpers.shutdown_all();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn sandbox_bridge_exposes_activation_gated_add_to_prompt() {
        let (base, state, task) = spawn_test_sandbox().await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for (ticket_id, overlay, inline_embed) in [
            ("ref-sidebar", true, false),
            ("ref-inline", false, true),
        ] {
            state.insert(
                ticket_id.into(),
                TicketState {
                    frame_nonce: format!("nonce-{ticket_id}"),
                    enable_pointing_overlay: overlay,
                    inline_embed,
                    target: TicketTarget::File {
                        payload: FilePayload::InMemory {
                            bytes: b"<!doctype html><html><body><button id=\"add\">Add</button></body></html>".to_vec(),
                        },
                        layout: FileLayout::Html,
                    },
                },
            );
            let response = client
                .get(format!("{base}/sandbox/{ticket_id}/index.html"))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_security_headers(response.headers());
            assert_eq!(
                response.headers()[header::CONTENT_SECURITY_POLICY],
                FILE_CSP
            );
            let body = response.text().await.unwrap();
            assert!(body.contains("pt_sandbox_reference"));
            assert!(body.contains("addToPrompt"));
            assert!(body.contains("Object.defineProperty(window,\"polytome\""));
            assert!(body.contains("navigator.userActivation"));
            assert!(body.contains("MAX_REF_TEXT=20000"));
            assert!(body.contains("MAX_REF_LABEL=200"));
            assert!(body.contains("sliceUtf16"));
            assert!(body.contains("0xD800"));
            assert!(body.contains("0xDBFF"));
            assert!(body.contains("truncated:truncated"));
            // Must be injected before the `if(!overlay) return;` guard so inline embeds also get it.
            let helper_pos = body.find("pt_sandbox_reference").unwrap();
            let overlay_guard_pos = body.find("if(!overlay) return;").unwrap();
            assert!(
                helper_pos < overlay_guard_pos,
                "pt_sandbox_reference helper must be registered before overlay early return"
            );
        }
        task.abort();
    }
}
