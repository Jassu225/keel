# tui.py <trial> <cwd> <seconds> <prompt> [<second>:<text> …]: full-screen grok in a pty, typing each text and Enter at its second;
# prints active_sessions over time. TUI_CMD: another program than grok (keel-grok); TUI_FLAGS: its flags; TUI_OUT: where the screen goes.
# Needs config.toml in the trial's home and a fake model still running on its port.
import shutil,os,pty,sys,time,select,json,glob,signal,struct,fcntl,termios
T,cwd,secs,prompt=sys.argv[1],sys.argv[2],float(sys.argv[3]),sys.argv[4]
env=dict(HOME=T+'/home',GROK_HOME=T+'/home/.grok',PATH=T+'/bin:'+os.path.dirname(shutil.which('node'))+':/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR=T+'/tmp',TERM='xterm-256color')
pid,fd=pty.fork()
if pid==0:
    os.chdir(cwd); os.execve(os.environ.get('TUI_CMD') or os.path.expanduser('~/.grok/bin/grok'),['grok',*os.environ.get('TUI_FLAGS','--trust --always-approve').split(),prompt],env)
fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',40,120,0,0))
stop=[];signal.signal(signal.SIGTERM,lambda *a:stop.append(1)) # stopped from outside: as at its last second
out=b'';t0=time.time();last=None;keys=sorted((float(k.split(':',1)[0]),k.split(':',1)[1]) for k in sys.argv[5:])
while time.time()-t0<secs and not stop:
    if select.select([fd],[],[],0.2)[0]:
        try: got=os.read(fd,65536)
        except OSError: break
        if not got: break # closed; its process is then waited for by nobody but us
        out+=got
    if keys and time.time()-t0>=keys[0][0]:
        os.write(fd,keys.pop(0)[1].encode()); time.sleep(0.5); os.write(fd,b'\r')
    try: a=open(T+'/home/.grok/active_sessions.json').read()
    except OSError: a=None
    if a!=last: print(round(time.time()-t0,1),'active:',a); last=a
print('grok pid',pid)
if os.waitpid(pid,os.WNOHANG)==(0,0): os.kill(pid,signal.SIGHUP); time.sleep(4)
try: print('after hangup active:',open(T+'/home/.grok/active_sessions.json').read())
except OSError as e: print(e)
open(os.environ.get('TUI_OUT') or T+'/tui.raw','wb').write(out)
try: os.kill(pid,signal.SIGKILL)
except OSError: pass
