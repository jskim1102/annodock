package ai.deepi.auth.common.web;

import org.springframework.stereotype.Component;
import tools.jackson.core.JsonParser;
import tools.jackson.databind.BeanDescription;
import tools.jackson.databind.DeserializationConfig;
import tools.jackson.databind.DeserializationContext;
import tools.jackson.databind.ValueDeserializer;
import tools.jackson.databind.deser.ValueDeserializerModifier;
import tools.jackson.databind.deser.std.DelegatingDeserializer;
import tools.jackson.databind.module.SimpleModule;

/** 같은 키가 반복된 본문에서 마지막 값만 사용. 기본 동작은 앞의 값이 잘못되면 뒤의 값을 보지 않고 거부 */
@Component
class LastKeyWinsModule extends SimpleModule {

    LastKeyWinsModule() {
        setDeserializerModifier(new ValueDeserializerModifier() {
            @Override
            public ValueDeserializer<?> modifyDeserializer(
                    DeserializationConfig config, BeanDescription.Supplier bean, ValueDeserializer<?> deserializer) {
                return bean.getBeanClass().isRecord() ? new TreeFirstDeserializer(deserializer) : deserializer;
            }
        });
    }

    private static final class TreeFirstDeserializer extends DelegatingDeserializer {

        TreeFirstDeserializer(ValueDeserializer<?> delegate) {
            super(delegate);
        }

        @Override
        protected ValueDeserializer<?> newDelegatingInstance(ValueDeserializer<?> delegate) {
            return new TreeFirstDeserializer(delegate);
        }

        @Override
        public Object deserialize(JsonParser parser, DeserializationContext context) {
            try (JsonParser tree = context.readTree(parser).traverse(context)) {
                tree.nextToken();
                return super.deserialize(tree, context);
            }
        }
    }
}
