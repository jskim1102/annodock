# auth backend 이미지 — Spring Boot 앱, 시작할 때 Flyway가 DB 구조를 확인한 뒤 요청을 받음
FROM eclipse-temurin:25-jdk-noble AS build
WORKDIR /build
COPY gradlew settings.gradle build.gradle ./
COPY gradle/ gradle/
COPY src/main/ src/main/
# 내려받은 의존성은 BuildKit 캐시에 두고 다음 빌드에서 재사용
RUN --mount=type=cache,target=/root/.gradle ./gradlew --no-daemon bootJar \
    && java -Djarmode=tools -jar build/libs/auth-service.jar extract --layers --launcher --destination extracted

FROM eclipse-temurin:25-jre-noble
WORKDIR /app

# 바뀌는 빈도가 낮은 것부터 복사 — 소스만 바뀌면 마지막 layer만 새로 만듦
# 서명 키와 .env는 이미지에 넣지 않음 → 실행할 때 읽기 전용 mount (compose: ./keys:/app/keys:ro)
COPY --from=build /build/extracted/dependencies/ ./
COPY --from=build /build/extracted/spring-boot-loader/ ./
COPY --from=build /build/extracted/snapshot-dependencies/ ./
COPY --from=build /build/extracted/application/ ./

EXPOSE 8000

# 빈 값 = X-Forwarded-For를 아무에게서도 믿지 않음. 실제 값은 .env의 FORWARDED_ALLOW_IPS로 덮어씀
ENV FORWARDED_ALLOW_IPS=""
# 비밀번호 1건 계산에 64MB, 동시에 4건까지 계산 → 512MB보다 줄이면 메모리 부족이 발생할 수 있음
# 메모리가 부족하면 연결 스레드만 종료되어 실행 중이지만 응답하지 않는 상태가 될 수 있음 → 프로세스를 종료하여 다시 시작되게 함
# 메모리를 제한한 컨테이너에서는 JVM이 Serial GC를 선택하여 로그인 처리량이 약 40% 감소 → G1으로 고정
ENV JDK_JAVA_OPTIONS="-Xmx512m -XX:+UseG1GC -XX:+ExitOnOutOfMemoryError"

# exec 형식: java가 PID 1이 되어 docker stop의 종료 신호를 직접 받음
CMD ["java", "org.springframework.boot.loader.launch.JarLauncher"]
