package ai.deepi.auth.common.text;

import java.math.BigInteger;

/** v1.4.0(Python)의 int()와 같은 정수 해석. 앞뒤 공백, 부호, 앞자리 0, 숫자 사이의 _를 허용 */
public final class PythonInteger {

    private static final int MAX_DIGITS = 4300;

    private PythonInteger() {}

    public static BigInteger parse(String text) {
        String value = UnicodeText.strip(text);
        boolean signed = value.startsWith("-") || value.startsWith("+");
        StringBuilder digits = new StringBuilder();
        boolean afterDigit = false;
        for (int c : value.substring(signed ? 1 : 0).codePoints().toArray()) {
            int digit = Character.digit(c, 10);
            if (digit >= 0) {
                digits.append(digit);
            } else if (c != '_' || !afterDigit) {
                throw new NumberFormatException("not an integer");
            }
            afterDigit = digit >= 0;
        }
        if (!afterDigit || digits.length() > MAX_DIGITS) {
            throw new NumberFormatException("not an integer");
        }
        BigInteger number = new BigInteger(digits.toString());
        return value.startsWith("-") ? number.negate() : number;
    }
}
