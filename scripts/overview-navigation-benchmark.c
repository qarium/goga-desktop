// macOS-only, read-only sampler. Start with the dedicated groups spawned by
// this benchmark and include descendants even if they created a new group.
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#define MAX_PIDS 2048
int main(int argc, char **argv) {
  for (int arg=1;arg<argc;arg++) {
    const int single=argv[arg][0]=='p',tree=argv[arg][0]=='t',id=atoi(argv[arg]+(single||tree));
    if(id<=1) return 2;
    pid_t pids[MAX_PIDS];
    int count=(single||tree) ? 1 : proc_listpgrppids(id,pids,sizeof(pids));
    if(single||tree) pids[0]=id;
    if(count>=MAX_PIDS) return 3;
    for(int j=0;j<count;j++) {
      struct rusage_info_v4 r={0};
      if(proc_pid_rusage(pids[j],RUSAGE_INFO_V4,(rusage_info_t*)&r)) continue;
      struct proc_fdinfo fds[4096];
      const int bytes=proc_pidinfo(pids[j],PROC_PIDLISTFDS,0,fds,sizeof(fds));
      if(bytes >= (int)sizeof(fds)) return 4;
      const int nfds=bytes/(int)sizeof(*fds);
      int kqueues=0;
      for(int i=0;i<nfds;i++) if(fds[i].proc_fdtype==PROX_FDTYPE_KQUEUE) kqueues++;
      printf("%d %d %llu %llu %d %d %llu\n",id,pids[j],r.ri_phys_footprint,r.ri_user_time+r.ri_system_time,nfds,kqueues,r.ri_proc_start_abstime);
      if (!single) {
        pid_t children[MAX_PIDS];
        int n=proc_listchildpids(pids[j],children,sizeof(children));
        if(n>=MAX_PIDS) return 3;
        for(int i=0;i<n;i++){int k;for(k=0;k<count&&pids[k]!=children[i];k++);
          if(k==count){if(count==MAX_PIDS)return 3;pids[count++]=children[i];}}
      }
    }
  }
  return 0;
}
