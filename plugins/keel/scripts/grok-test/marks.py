import json,glob,re,sys,os
T=sys.argv[1]
for o in sys.argv[2:]:
  for f in sorted(glob.glob(f'{T}/out-{o}/req-*.json'),key=lambda f:int(re.findall(r'(\d+).json',f)[0])):
    d=json.load(open(f)); 
    if len(d.get('tools',[]))<2: continue
    r={}
    for i,m in enumerate(d['messages']):
        s=json.dumps(m)
        for k in('RULES','SKILL','START'):
            x=sorted(set(re.findall(k+r'-\d\d\d',s)))
            if x: r[f'{k}@{i}:{m["role"]}']=(len(x),x[0],x[-1])
        for k in('CLAUDE-MARK','AGENTS-MARK','long-one','Args: '): 
            if k in s: r.setdefault(k,[]).append(i)
    print(o,os.path.basename(f),r); print('   last:',json.dumps(d['messages'][-1]['content'])[:500])
