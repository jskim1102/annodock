package ai.deepi.auth.common.web;

import java.io.CharArrayWriter;
import org.apache.catalina.valves.AbstractAccessLogValve;

/** 요청마다 한 줄을 표준 출력에 기록. SNS 로그인의 code와 state가 남지 않도록 query는 제외 */
class StdoutAccessLogValve extends AbstractAccessLogValve {

    StdoutAccessLogValve() {
        setPattern("%a \"%m %U %H\" %s");
    }

    @Override
    protected void log(CharArrayWriter message) {
        System.out.println(message);
    }
}
