import sys
src=open(sys.argv[1]).read().split("\n")
out=[]
for l in src:
    t=l.strip()
    if t.startswith("//"): continue
    if t=="" : continue
    out.append(t)
open(sys.argv[2],"w").write("\n".join(out)+"\n")
