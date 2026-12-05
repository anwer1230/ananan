# Operating Systems Mini Project: Scheduling Real-Time Jobs with EDF

## Problem Statement
Schedule 10 real-time jobs (`j1`..`j10`) on **3 identical CPUs** using **Earliest-Deadline First (EDF)**, assigning each job to the **first available CPU**.

## Why Original EDF Fails on 3 CPUs
1. **Individual Infeasibility (`j5`)**: `j5` has `r = 6, p = 9, d = 10` (`d - r = 4 < p = 9`), impossible on any single sequential CPU.
2. **Capacity Deficit (`71 > 60`)**: Total processing work is `71` units, while 3 CPUs in `[0, max(d)=20]` provide at most `3 × 20 = 60` CPU-units (`11`-unit deficit).
3. **Non-Preemptive Blocking (`j6`)**: At `t = 1`, CPUs 1–3 become occupied until `t = 6`, blocking `j6 (r=2, p=2, d=5)` past its deadline.

## Proposed Job-Set Solutions on 3 CPUs
- **Deadline Relaxation (`deadline_relaxation`)**: Keep all 10 jobs and original `(r, p)` on 3 CPUs; extend infeasible deadlines (`j6: 5→8`, `j3: 10→11`, `j5: 10→17`, `j8: 16→18`, `j2: 20→26`, `j9: 20→28`). Result: `10/10 OK`, `Makespan = 28`.
- **Admission Control (`admission_control`)**: Shed overloaded jobs `{j1, j5}` on 3 CPUs while preserving exact original `(r, p, d)` for the remaining 8 jobs. Result: `8/8 OK`, `Makespan = 20`.
- **Burst Time Compression (`burst_compression`)**: Optimize/scale burst times (`p' = max(1, floor(0.5 * p))`) on 3 CPUs keeping all 10 jobs and original `(r, d)`. Result: `10/10 OK`, `Makespan = 15`.
- **Hardware Scaling (`add_cpu_moldable`)**: Add a 4th CPU with unit-slice moldable EDF. Result: `10/10 OK`, `Makespan = 18`.
