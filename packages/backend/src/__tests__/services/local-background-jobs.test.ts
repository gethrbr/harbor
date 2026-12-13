import {
  LOCAL_JOBS_NOTICE,
  LOCAL_JOBS_SWITCH,
  localBackgroundJobsOff,
} from '@/services/local-edition/background-jobs';

describe('local background jobs switch', () => {
  const saved = process.env[LOCAL_JOBS_SWITCH];
  afterEach(() => {
    if (saved === undefined) delete process.env[LOCAL_JOBS_SWITCH];
    else process.env[LOCAL_JOBS_SWITCH] = saved;
  });

  it('runs the jobs unless harbor.env says off', () => {
    delete process.env[LOCAL_JOBS_SWITCH];
    expect(localBackgroundJobsOff()).toBe(false);
    process.env[LOCAL_JOBS_SWITCH] = 'on';
    expect(localBackgroundJobsOff()).toBe(false);
    process.env[LOCAL_JOBS_SWITCH] = ' OFF ';
    expect(localBackgroundJobsOff()).toBe(true);
  });

  it('tells the person how to turn them off', () => {
    expect(LOCAL_JOBS_NOTICE).toContain(`${LOCAL_JOBS_SWITCH}=off`);
    expect(LOCAL_JOBS_NOTICE).toContain(
      'then run harbor local stop and harbor local.'
    );
  });
});
