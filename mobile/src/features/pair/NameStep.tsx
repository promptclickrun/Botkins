import { router } from "expo-router";
import { useLayoutEffect, useRef, useState } from "react";
import { keep, readKept } from "@/state/keep";
import { Button, Field, Sheet, space, T } from "@/ui";
import { nameResponder } from "./askName";
import { cleanPerson, PERSON_KEY, PERSON_MAX, personProblem } from "./person";

/**
 * "Your name": asked before this phone pairs with a computer or asks to join a team, so the
 * computer's owner sees "Jordan" and not only "iPhone". One field, filled with the last name given.
 */
export default function NameStep() {
  const [name, setName] = useState("");
  const [answer] = useState(nameResponder);
  const edited = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    let active = true;
    void readKept(PERSON_KEY).then(
      (saved) => { if (active && mounted.current && !edited.current && saved) setName(saved); },
      () => {},
    );
    // A swipe cancels, but React replaying the effect is not a dismissal.
    return () => {
      active = false;
      mounted.current = false;
      queueMicrotask(() => { if (!mounted.current) answer(null); });
    };
  }, [answer]);
  const problem = personProblem(name);
  const tooLong = cleanPerson(name).length > PERSON_MAX;
  const finish = (value: string | null) => {
    if (!mounted.current) return;
    mounted.current = false;
    if (answer(value) && value) void keep(PERSON_KEY, value).catch(() => {});
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };
  const submit = () => { if (!problem) finish(cleanPerson(name)); };
  return (
    <Sheet title="Your name" onClose={() => finish(null)}>
      <T variant="callout" color="muted" style={{ paddingHorizontal: space.xs }}>
        Shown to the computer's owner, beside this phone.
      </T>
      <Field
        label="Your name"
        placeholder="Jordan"
        value={name}
        onChangeText={(text) => { edited.current = true; setName(text); }}
        autoCapitalize="words"
        autoComplete="name"
        textContentType="name"
        maxLength={PERSON_MAX}
        returnKeyType="done"
        onSubmitEditing={submit}
        error={tooLong ? (problem ?? undefined) : undefined}
        autoFocus
      />
      <Button title="Continue" size="lg" wide disabled={!!problem} onPress={submit} />
    </Sheet>
  );
}
