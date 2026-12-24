package ai.deepi.auth.signup;

import ai.deepi.auth.common.web.EmailAddress;
import jakarta.validation.Constraint;
import jakarta.validation.Payload;
import jakarta.validation.ReportAsSingleViolation;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import org.hibernate.validator.constraints.CodePointLength;

record SignupRequest(
        // '@'를 금지하여 로그인할 때 이메일과 아이디를 구분
        @NotNull @CodePointLength(min = 3, max = 64) @Pattern(regexp = "^[^@]+$") @NoNul String username,
        @NotNull @EmailAddress String email,
        @NotNull @CodePointLength(min = 8, max = 128) String password) {

    /** PostgreSQL은 NUL을 저장할 수 없음 */
    @Pattern(regexp = "[^\\x00]*")
    @ReportAsSingleViolation
    @Constraint(validatedBy = {})
    @Retention(RetentionPolicy.RUNTIME)
    @interface NoNul {

        String message() default "Value error, username must not contain NUL characters";

        Class<?>[] groups() default {};

        Class<? extends Payload>[] payload() default {};
    }
}
