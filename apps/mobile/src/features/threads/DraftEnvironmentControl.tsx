import { T, useGT, Var } from "gt-react-native";
import { Pressable } from "react-native";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

import * as Dialog from "../../components/ui/Dialog";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";

export function DraftEnvironmentControl(props: {
  readonly label: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly machineKind: EnvironmentMachineKind;
  readonly disabled: boolean;
  readonly onChooseEnvironment: () => void;
}) {
  const gt = useGT();
  const disconnected = props.connectionState !== "connected";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        disconnected
          ? gt`Choose environment, ${{ label: props.label }}, Offline`
          : gt`Choose environment, ${{ label: props.label }}, Connected`
      }
      disabled={props.disabled}
      onPress={props.onChooseEnvironment}
      className="flex-row items-center gap-1.5 rounded-xl px-3 py-2 active:opacity-65"
    >
      <EnvironmentMachineSymbol
        kind={props.machineKind}
        size={13}
        tintColorClassName="accent-icon-muted"
      />
      <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
        <T>
          on <Var>{props.label}</Var>
        </T>
      </Text>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
      {disconnected ? <ConnectionStatusDot state="error" pulse={false} size={6} /> : null}
    </Pressable>
  );
}

export function OwnerPlacementControl(props: {
  readonly explicitLocal: boolean;
  readonly localAvailable: boolean;
  readonly disabled: boolean;
  readonly onMacBook: () => void;
  readonly onWorkers: () => void;
}) {
  const gt = useGT();
  const choose = () => {
    if (props.disabled) return;
    void Dialog.choose(gt`Run on`, [
      { text: gt`Workers`, onPress: props.onWorkers },
      props.localAvailable
        ? { text: gt`My MacBook`, onPress: props.onMacBook }
        : {
            text: gt`My MacBook unavailable`,
            onPress: () =>
              Dialog.alert(
                gt`My MacBook unavailable`,
                gt`Connect your MacBook and open this project there to use it.`,
              ),
          },
    ]);
  };
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      accessibilityLabel={props.explicitLocal ? gt`Run on My MacBook` : gt`Run on Workers`}
      onPress={choose}
      className="flex-row items-center gap-1.5 rounded-xl px-3 py-2 active:opacity-65"
    >
      <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
        {props.explicitLocal ? gt`My MacBook` : gt`Workers`}
      </Text>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}
