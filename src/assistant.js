// Grid Assistant panel. The answers come from Claude via /api/assistant, which looks up the signed-in
// user's own pipeline with read-only tools (see server/assistant.js). Nothing here answers locally:
// if the request fails, the panel says so instead of guessing.
import {$,esc,escAttr,cap} from './helpers.js';
import {AI_SUGG,currentUserName} from './state.js';
import {apiFetch} from './sb.js';

const history=[];   // [{role:'user'|'assistant',content}] — plain text, sent back each turn for context
let busy=false;

export function openAI(){
  $('#aipanel').classList.add('open');$('#aifab').style.display='none';
  if(!$('#aibody').dataset.init){
    aiBot(`Hey ${esc(cap(currentUserName))} — ask me about your pipeline. I look up your live data to answer, and I’ll say so when it doesn’t show something.`);
    renderSugg();$('#aibody').dataset.init=1;
  }
}
export function closeAI(){$('#aipanel').classList.remove('open');$('#aifab').style.display='grid';}
function renderSugg(){$('#aisugg').innerHTML=AI_SUGG.map(s=>`<button data-action="ai-suggest" data-id="${escAttr(s)}">${esc(s)}</button>`).join('');}

function scroll(){$('#aibody').scrollTop=1e6;}
function aiBot(html,cls){const d=document.createElement('div');d.className='msg bot'+(cls?' '+cls:'');d.innerHTML=html;$('#aibody').appendChild(d);scroll();return d;}
function aiMe(t){const d=document.createElement('div');d.className='msg me';d.textContent=t;$('#aibody').appendChild(d);scroll();}

// Claude's reply is plain text with light markdown. Escape everything first, then allow only
// **bold**, "- " bullets and line breaks — so nothing in a reply (or in a lead's name or notes that
// it quotes) can become markup.
function formatReply(text){
  return esc(text)
    .replace(/\*\*([^*\n]+)\*\*/g,'<b>$1</b>')
    .replace(/^[-*]\s+/gm,'• ')
    .replace(/\n/g,'<br>');
}
const TOOL_LABEL={query_leads:'lead search',get_pipeline_summary:'pipeline totals',get_rep_load:'rep workload',get_lead_detail:'lead record'};
function lookedAt(calls){
  const names=[...new Set((calls||[]).map(c=>TOOL_LABEL[c.name]||c.name))];
  return names.length?`<div class="msg-src">Looked up: ${esc(names.join(', '))}</div>`:'<div class="msg-src">No data lookups were made for this answer.</div>';
}
function setBusy(v){
  busy=v;
  const inp=$('#aiinput'); if(inp)inp.disabled=v;
  document.querySelectorAll('#aisugg button').forEach(b=>{b.disabled=v;});
}

export async function aiSend(preset){
  if(busy)return;
  const q=(preset||$('#aiinput').value).trim();if(!q)return;
  aiMe(q);$('#aiinput').value='';
  history.push({role:'user',content:q});
  setBusy(true);
  const thinking=aiBot('<span class="dots"><i></i><i></i><i></i></span> Looking at your pipeline…','thinking');
  try{
    const res=await apiFetch('/api/assistant',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({messages:history.slice(-12)})
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
    history.push({role:'assistant',content:data.answer});
    thinking.remove();
    aiBot(formatReply(data.answer)+lookedAt(data.toolCalls));
  }catch(err){
    history.pop(); // the failed question isn't part of the conversation Claude saw
    thinking.remove();
    aiBot(`Couldn’t get an answer — ${esc(err.message)}`,'err');
  }finally{
    setBusy(false);
    const inp=$('#aiinput'); if(inp)inp.focus();
  }
}
