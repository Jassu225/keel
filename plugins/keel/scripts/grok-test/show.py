import json,glob,re,sys,os
T,o=sys.argv[1:3]
for f in sorted(glob.glob(f'{T}/out-{o}/req-*.json'),key=lambda f:int(re.findall(r'(\d+).json',f)[0])):
    d=json.load(open(f)); ms=d['messages']
    if len(d.get('tools',[]))<2: continue
    print('==',os.path.basename(f),len(d['tools']),'tools',len(ms),'msgs'); 
    for m in ms[-2:]: print('  ',m['role'],json.dumps(m.get('tool_calls') or m['content'])[:900])
    s=json.dumps(ms); print('  marks:',{k:(len(x),x[-1:] ) for k in('START','SKILL') for x in [sorted(set(re.findall(k+r'-\d\d\d',s)))]},[k for k in('PROMPT-CTX','POST-CTX','SUB-CTX','STOP-BLOCK','DENY-REASON','CLAUDE-MARK','AGENTS-MARK','PING-DESC','PONG') if k in s])
h=f'{T}/home/hooks.jsonl'
if os.path.exists(h):
    envs={}
    for l in open(h):
        d=json.loads(l); i=d['input']; envs.setdefault(d['e'],d['env']); [i.pop(k,None) for k in('timestamp','workspaceRoot','hookEventName')]; print(d['e'],d['cwd'][-5:],json.dumps(i)[:600])
    print('hook env:',envs.get('SessionStart'))
