import { BadRequestException } from '@nestjs/common';
import { IsString } from 'class-validator';
import { MAX_VALIDATION_MESSAGES, OneObjectValidationPipe } from './oneObjectValidationPipe.js';

class NamedDTO {
  @IsString()
  name!: string;
}

describe('OneObjectValidationPipe', () => {
  const pipe = new OneObjectValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const messagesOf = async (value: unknown): Promise<unknown> => {
    const err = await pipe.transform(value, { type: 'body', metatype: NamedDTO }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    return ((err as BadRequestException).getResponse() as { message: unknown }).message;
  };

  it('makes an instance of an object, as before', async () => {
    await expect(pipe.transform({ name: 'a' }, { type: 'body', metatype: NamedDTO })).resolves.toBeInstanceOf(NamedDTO);
    expect(await messagesOf({ name: 1 })).toEqual(['name must be a string']);
  });

  it('refuses a list where the route declares one object, with one message', async () => {
    expect(await messagesOf([{ name: 'a' }])).toBe('The body must be an object and not a list.');
  });

  it('leaves a list alone where the route declares one, and in a parameter that is not the body', async () => {
    await expect(pipe.transform([{ a: 1 }], { type: 'body', metatype: Array })).resolves.toEqual([{ a: 1 }]);
    await expect(pipe.transform([{ name: 'a' }], { type: 'custom', metatype: NamedDTO })).resolves.toEqual([{ name: 'a' }]);
  });

  it('does not name every one of a thousand errors', async () => {
    const messages = (await messagesOf({ name: 'a', ...Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, 1])) })) as string[];
    expect(messages).toHaveLength(MAX_VALIDATION_MESSAGES + 1);
    expect(messages[0]).toBe('property k0 should not exist');
  });
});
