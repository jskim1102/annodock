package ai.deepi.auth.ratelimit;

/** 키마다 요청 수를 제한. 집계는 메모리에 두므로 재시작하면 초기화되고 서버 사이에 공유되지 않음 */
interface Limiter {

    /** 한도 안이면 집계하고 true */
    boolean tryAcquire(String key);
}
