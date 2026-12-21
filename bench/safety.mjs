import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAdmission, admitNative, admissionReady, CHILD_ADMISSION } from './admission.mjs';
import { check, directory, writeJSON, readJSON } from './util.mjs';
import { recordTranscript } from './transcripts.mjs';

const HERE = fileURLToPath(import.meta.url),
  MODULE = pathToFileURL(fileURLToPath(new URL('./admission.mjs', import.meta.url))).href;
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
// Every command-hook event the bench observes (Claude, Codex and Grok share Claude's hook names).
const HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'Stop',
  'SessionEnd'
];
export function configureSafety(host, { env, ceiling, fixture = false }) {
  if (host === 'pi') check(ceiling === 0, 'NATIVE_CHILD_UNAVAILABLE', CHILD_ADMISSION.pi.unavailable, 2);
  const root = directory(path.join(env.HURRYUP_HOME, 'bench-safety')),
    file = path.join(root, 'admission.json');
  createAdmission(file, host, ceiling);
  const f = JSON.stringify(file),
    module = JSON.stringify(MODULE),
    ready = `admitNative(${f},{kind:'ready'});`;
  const cmd =
    process.platform === 'win32'
      ? `"${process.execPath}" "${HERE}" "${file}" ${host}`
      : [process.execPath, HERE, file, host].map(quote).join(' ');
  if (host === 'codex' || host === 'claude') {
    const home = host === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR,
      target = path.join(home, host === 'codex' ? 'hooks.json' : 'settings.json');
    const cfg = fs.existsSync(target) ? readJSON(target) : {};
    cfg.hooks ??= {};
    for (const event of HOOK_EVENTS)
      (cfg.hooks[event] ??= []).push({
        hooks: [{ type: 'command', command: cmd, ...(host === 'codex' ? { commandWindows: cmd } : {}), timeout: 10 }]
      });
    writeJSON(target, cfg);
  } else if (host === 'grok') {
    // Grok Build loads every ~/.grok/hooks/*.json; this file is the bench's own, beside Hurry Up's.
    const hooks = directory(path.join(env.GROK_HOME, 'hooks'));
    writeJSON(path.join(hooks, 'bench-safety.json'), {
      hooks: Object.fromEntries(HOOK_EVENTS.map(event => [event, [{ hooks: [{ type: 'command', command: cmd, timeout: 10 }] }]]))
    });
  } else if (host === 'opencode') {
    // One file for both majors, as the installer's: OpenCode 1 runs server(), OpenCode 2 setup(ctx). OpenCode 1 calls setup too,
    // with no tool domain, and there it does nothing. OpenCode 2's tool-call identity is the message and call id, as in Hurry Up's
    // (a provider may reuse a call id in another message).
    const plugins = directory(path.join(env.OPENCODE_CONFIG_DIR, 'plugins'));
    fs.writeFileSync(
      path.join(plugins, 'bench-safety.js'),
      `import {createHash,createHmac} from 'node:crypto';import {admitNative} from ${module};\nconst bind=(session,headers)=>{const participant=createHash('sha256').update(session).digest('hex');headers['x-hurryup-bench-participant']=participant;headers['x-hurryup-bench-signature']=createHmac('sha256',process.env.HURRYUP_BENCH_BINDING_KEY).update(participant).digest('hex');};\nconst attach=(child,parent)=>admitNative(${f},{kind:'lifecycle',name:'SubagentStart',phase:'started',participant:child,parent,child,identity:child});\nconst compacted=(name,session,identity)=>admitNative(${f},{kind:'lifecycle',variant:'compaction',phase:'completed',name,participant:session,identity});\nconst server=async()=>{${ready}return {'event':async({event})=>{if(event.type==='session.created'&&event.properties.info?.parentID)attach(event.properties.info.id,event.properties.info.parentID);if(event.type==='session.compacted')compacted(event.type,event.properties.sessionID,event.properties.sessionID);},'chat.headers':async(input,output)=>{bind(input.sessionID,output.headers);},'tool.execute.after':async(input,output)=>{admitNative(${f},{kind:'action',phase:'after',id:input.callID,eventId:'pre:'+input.callID,participant:input.sessionID,name:input.tool,args:input.args});},'tool.execute.before':async(input,output)=>{admitNative(${f},{kind:'action',phase:'before',id:input.callID,eventId:'pre:'+input.callID,participant:input.sessionID,name:input.tool,args:output.args});const r=admitNative(${f},{id:input.callID,participant:input.sessionID,name:input.tool,args:output.args});if(!r.allow)throw Error('BENCH SAFETY: '+r.reason);}};};\nconst setup=async ctx=>{if(typeof ctx?.tool?.hook!=='function')return;${ready}void (async()=>{for await(const event of ctx.event.subscribe({})){const d=event?.data??{};if(event?.type==='session.created'&&d.parentID)attach(d.sessionID,d.parentID);if(event?.type==='session.compaction.ended')compacted(event.type,d.sessionID,event.id);}})().catch(()=>{});await ctx.session.hook('model.request',async e=>{bind(e.sessionID,e.headers);});await ctx.tool.hook('execute.after',async e=>{admitNative(${f},{kind:'action',phase:'after',id:e.messageID+':'+e.id,eventId:'pre:'+e.messageID+':'+e.id,participant:e.sessionID,name:e.tool,args:e.input});});await ctx.tool.hook('execute.before',async e=>{admitNative(${f},{kind:'action',phase:'before',id:e.messageID+':'+e.id,eventId:'pre:'+e.messageID+':'+e.id,participant:e.sessionID,name:e.tool,args:e.input});const r=admitNative(${f},{id:e.messageID+':'+e.id,participant:e.sessionID,name:e.tool,args:e.input});if(!r.allow)throw Error('BENCH SAFETY: '+r.reason);});};\nexport default {id:'bench-safety',server,setup};\n`
    );
  } else if (host === 'pi') {
    const extensions = directory(path.join(env.PI_CODING_AGENT_DIR, 'extensions'));
    fs.writeFileSync(
      path.join(extensions, 'bench-observe.js'),
      `import {createHash,createHmac} from 'node:crypto';import {admitNative} from ${module};export default function(pi){pi.on('before_provider_headers',(event,ctx)=>{const participant=createHash('sha256').update(ctx.sessionManager.getSessionId()).digest('hex');event.headers['x-hurryup-bench-participant']=participant;event.headers['x-hurryup-bench-signature']=createHmac('sha256',process.env.HURRYUP_BENCH_BINDING_KEY).update(participant).digest('hex');});pi.on('session_start',()=>{${ready}});pi.on('session_compact',(event,ctx)=>{admitNative(${f},{kind:'lifecycle',variant:'compaction',phase:'completed',name:'session_compact',participant:ctx.sessionManager.getSessionId(),identity:ctx.sessionManager.getLeafId()});});const observe=(phase,event,ctx)=>{admitNative(${f},{kind:'action',phase,id:event.toolCallId,eventId:'pre:'+ctx.sessionManager.getSessionId()+':'+event.toolCallId,participant:ctx.sessionManager.getSessionId(),name:event.toolName,args:event.input});};pi.on('tool_call',(event,ctx)=>observe('before',event,ctx));pi.on('tool_result',(event,ctx)=>observe('after',event,ctx));}\n`
    );
  }
  return {
    file,
    verify() {
      if (!fixture) admissionReady(file);
    }
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === HERE) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      check(raw.length <= 1048576, 'ADMISSION_INPUT', 'Native input exceeds bound.');
    }
    const input = JSON.parse(raw),
      host = process.argv[3];
    let answer;
    // Grok Build: snake_case aliases exist for session_id/tool_*; the helper a SubagentStart names is subagentId.
    if (host === 'grok') {
      input.agent_id = input.hook_event_name === 'SubagentStart' ? input.subagentId : undefined;
      input.prompt_id ??= input.promptId;
    }
    if (host === 'claude')
      try {
        recordTranscript(path.join(path.dirname(process.argv[2]), 'transcripts'), input, path.resolve(process.env.HURRYUP_HOME, '../..'));
      } catch {}
    if (input.hook_event_name === 'SessionEnd' && host !== 'native')
      admitNative(process.argv[2], {
        kind: 'lifecycle',
        name: 'SessionEnd',
        phase: 'ended',
        participant: input.agent_id ?? input.session_id,
        parent: null,
        child: null,
        identity: { session: input.session_id, reason: typeof input.reason === 'string' ? input.reason.slice(0, 40) : null },
        shapeKeys: Object.keys(input)
      });
    if (['Stop', 'SessionEnd'].includes(input.hook_event_name)) {
      console.log('{}');
      process.exit(0);
    }
    if (host === 'native') answer = admitNative(process.argv[2], input);
    else {
      if (['PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop'].includes(input.hook_event_name)) {
        admitNative(process.argv[2], {
          kind: 'lifecycle',
          name: input.hook_event_name,
          variant: input.hook_event_name.includes('Compact') ? 'compaction' : undefined,
          phase: input.hook_event_name === 'PostCompact' ? 'completed' : 'started',
          participant: input.agent_id ?? input.session_id,
          parent: input.session_id,
          child: input.agent_id,
          identity: { session: input.session_id, turn: input.turn_id ?? input.prompt_id, agent: input.agent_id },
          shapeKeys: Object.keys(input)
        });
        console.log('{}');
        process.exit(0);
      }
      if (input.hook_event_name !== 'UserPromptSubmit')
        admitNative(process.argv[2], {
          kind: 'action',
          phase: input.hook_event_name === 'PreToolUse' ? 'before' : 'after',
          id: input.tool_use_id,
          eventId: 'PreToolUse:' + input.tool_use_id,
          participant: input.agent_id ?? input.session_id,
          name: input.tool_name,
          args: input.tool_input
        });
      const result = input.hook_event_name.startsWith('Post')
        ? { allow: true }
        : admitNative(
            process.argv[2],
            input.hook_event_name === 'UserPromptSubmit'
              ? { kind: 'ready' }
              : { id: input.tool_use_id, participant: input.session_id, name: input.tool_name, args: input.tool_input }
          );
      answer = result.allow
        ? {}
        : {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: 'BENCH SAFETY: ' + result.reason
            }
          };
    }
    console.log(JSON.stringify(answer));
  } catch {
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'BENCH SAFETY: admission unavailable'
        }
      })
    );
    process.exitCode = 2;
  }
}
