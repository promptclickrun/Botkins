// The app's one Modal: what it covers rests, and what it shows may move (cover.tsx). Use this one,
// not React Native's; tests/motion.test.ts checks.
import { Modal as NativeModal, type ModalProps } from "react-native";
import { FaceCover } from "./cover";

export function Modal({ children, visible = true, ...props }: ModalProps) {
  return (
    <NativeModal visible={visible} {...props}>
      <FaceCover on={visible}>{children}</FaceCover>
    </NativeModal>
  );
}
