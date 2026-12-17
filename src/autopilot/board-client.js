// Browser script for the autopilot board (dashboard.ts inlines it): the job panel and its buttons.
// Plain JS, no build step; the server reads this file as text.
let JOBS=JSON.parse(document.getElementById("jobs").textContent);
let PEOPLE=JSON.parse(document.getElementById("people").textContent);
const panel=document.getElementById("panel");
const h=t=>String(t??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const named=t=>String(t??"").replace(/<@([A-Z0-9]+)>/g,(_,id)=>"@"+(PEOPLE[id]||id));
const unnamed=t=>Object.entries(PEOPLE).sort((a,b)=>b[1].length-a[1].length).reduce((x,[id,n])=>x.split("@"+n).join("<@"+id+">"),t);
const slack=t=>String(t).replace(/<([^|>]+)\|([^>]+)>/g,"$2").replace(/\*([^*]+)\*/g,"$1");
// Every minute: fetch the board and swap in what changed, without reloading the page (no flash, no re-animation).
let refresh=setTimeout(update,60000);
async function update(){
  clearTimeout(refresh);
  try{
    const r=await fetch(location.pathname,{cache:"no-store"});
    if(r.ok){
      const doc=new DOMParser().parseFromString(await r.text(),"text/html");
      for(const sel of [".stats",".board","footer"]){
        const now=document.querySelector(sel),next=doc.querySelector(sel);
        if(now&&next) now.innerHTML=next.innerHTML;
      }
      JOBS=JSON.parse(doc.getElementById("jobs").textContent);
      PEOPLE=JSON.parse(doc.getElementById("people").textContent);
      bind();
      apply(location.hash.slice(1)||"all");
    }
  }catch(e){}
  if(!panel.open) refresh=setTimeout(update,60000);
}
// Long text shows its first 7 lines (or the worker's short version) with a button for the rest.
function text(brief,full,cls=""){
  if(!full) return "";
  if(brief&&brief.trim()!==full.trim()) return `<p class="p-text ${cls}">${h(named(brief))}</p><details><summary class="p-more">Full write-up</summary><p class="p-text">${h(named(full))}</p></details>`;
  return `<p class="p-text p-clamp ${cls}">${h(named(full))}</p><button class="p-more" hidden>Show all</button>`;
}
function open(key){
  const j=JOBS.find(x=>x.key===key); if(!j) return;
  clearTimeout(refresh);
  const ask=j.state==="awaiting_approval", dry=j.mode==="dry-run";
  const acts=[];
  if(dry) acts.push(["live","Go live","primary"]);
  if(ask&&!dry){acts.push(["ok","Post questions","primary"],["edit","Post my edit",""],["skip","Skip questions, start fix",""]);}
  if(ask&&dry) acts.push(["ok","Preview (dry run)",""],["skip","Skip questions",""]);
  if(["questions_previewed","questions_posted","answered"].includes(j.state)) acts.push(["skip","Start the fix now",""]);
  if(["fix_blocked","fix_previewed","greptile_blocked","review_blocked","failed"].includes(j.state)) acts.push(["retry","Retry",dry?"":"primary"]);
  if(!["closed","stopped","pr_closed","merged"].includes(j.state)) acts.push(["stop","Stop","danger"]);
  panel.innerHTML=`<div class="p-head"><button class="p-close" aria-label="Close">×</button>
<div class="meta"><span>#${h(j.channelName)}</span>${dry?'<span class="dry">dry run</span>':""}${j.permalink?`<a href="${h(j.permalink)}" target="_blank" rel="noopener">Thread ↗</a>`:""}</div>
<h2 id="p-title">${h(j.title)}</h2><div class="state tone-${j.tone}" style="color:var(--tone)"><i></i>${h(j.stateLabel)}</div></div>
<div class="p-body">
${j.blocked?`<p class="p-why tone-${j.tone}"><b>Why it's ${j.state==="failed"?"failed":"blocked"}:</b> ${h(j.blocked)}</p>`:""}
${j.questions?`<h4>${j.questionsPosted?"Questions posted":"Questions to approve"}</h4>${ask&&!dry?`<textarea class="p-q" id="q">${h(named(j.questions))}</textarea>`:text("",j.questions,"p-q")}`:""}
${ask&&dry?'<p class="p-warn">This job is in dry run: posting only previews. Go live first to post in the thread.</p>':""}
${j.answers.length?`<h4>Answers</h4>${j.answers.map(a=>`<p class="p-text"><b>${h(a.who)}:</b></p>${text("",a.text)}`).join("")}`:""}
${j.summary?`<h4>What I found</h4>${text(j.brief,j.summary)}`:""}
${j.fix?`<h4>${j.fix.previous?"Previous attempt (a new run is queued)":"Fix"}</h4><div class="${j.fix.previous?"p-old":""}">${text(j.fix.brief,j.fix.summary)}<h4>Evidence</h4>${text("",j.fix.evidence)}</div>`:""}
${j.error?`<h4>Error</h4>${text("",j.error)}`:""}
<h4>History</h4><ul class="p-log">${j.log.map(l=>`<li>${h(new Date(l.at).toLocaleString("en-US",{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}))} · ${h(l.event)}</li>`).join("")}</ul>
</div>
${acts.length?`<div class="p-actions">${acts.map(([a,l,c])=>`<button class="btn ${c}" data-a="${a}">${l}</button>`).join("")}<div class="p-msg" id="msg"></div></div>`:""}`;
  panel.querySelector(".p-close").onclick=()=>panel.close();
  panel.querySelectorAll(".p-clamp").forEach(p=>{
    const more=p.nextElementSibling;
    if(!more?.classList.contains("p-more")) return;
    more.hidden=p.scrollHeight<=p.clientHeight+2;
    more.onclick=()=>{const c=p.classList.toggle("p-clamp");more.textContent=c?"Show all":"Show less";};
  });
  panel.querySelectorAll("[data-a]").forEach(b=>b.onclick=()=>act(j,b.dataset.a));
  panel.showModal();
}
async function act(j,a){
  const q=document.getElementById("q");
  const text=a==="edit"?unnamed(q.value):a;
  if(a==="edit"&&text.trim()===j.questions.trim()) return act(j,"ok");
  if(a==="stop"&&!confirm("Stop this job? Parcerito won't touch it again.")) return;
  const msg=document.getElementById("msg");
  panel.querySelectorAll(".btn").forEach(b=>b.disabled=true);
  msg.textContent="Working…";
  try{
    const r=await fetch("/act",{method:"POST",headers:{"Content-Type":"application/json","X-Board":"1"},body:JSON.stringify({key:j.key,text})});
    const body=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(body.error||r.statusText);
    msg.textContent=(body.said||[]).map(slack).join(" ")||"Done.";
    setTimeout(()=>panel.close(),2500);
  }catch(e){msg.textContent="Couldn't do it: "+e.message;panel.querySelectorAll(".btn").forEach(b=>b.disabled=false);}
}
panel.addEventListener("close",()=>update());
function bind(){
document.querySelectorAll(".col .copy").forEach(b=>b.onclick=async()=>{
  const cards=[...b.closest(".col").querySelectorAll(".card[data-pr]")];
  const text=cards.map(c=>`${c.dataset.title}: ${c.dataset.pr}`).join("\n");
  try{await navigator.clipboard.writeText(text);b.textContent=`Copied ${cards.length}`;}catch(e){b.textContent="Couldn't copy";}
  setTimeout(()=>b.textContent="Copy PRs",2000);
});
document.querySelectorAll(".card[data-key]").forEach(c=>{
  c.addEventListener("click",e=>{if(!e.target.closest("a")) open(c.dataset.key)});
  c.addEventListener("keydown",e=>{if(e.key==="Enter") open(c.dataset.key)});
});
}
bind();
setTimeout(()=>document.body.classList.add("loaded"),600);
