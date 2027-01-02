import type { ColorValue } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import { sizes } from './theme';

const icons = {
  index: <Path d="M2.5 5 9 2.5l6 2.5 6.5-2.5V19L15 21.5 9 19l-6.5 2.5ZM9 2.5V19M15 5v16.5" />,
  records: <Path d="M6 3h13v18H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 3v18m3-13h5m-5 4h4" />,
  collection: (
    <Path d="M3 3h7v7H3ZM3 14h7v7H3ZM14 14h7v7h-7ZM17.5 2l1.3 3.2L22 6.5l-3.2 1.3-1.3 3.2-1.3-3.2L13 6.5l3.2-1.3Z" />
  ),
  settings: (
    <>
      <Path d="M3 7h3m6 0h9M3 17h9m6 0h3" />
      <Circle cx={9} cy={7} r={3} />
      <Circle cx={15} cy={17} r={3} />
    </>
  ),
};

export function tabIcon(name: keyof typeof icons) {
  return function TabIcon({ color, focused }: { color: ColorValue; focused: boolean }) {
    return (
      <Svg
        width={sizes.tabIcon}
        height={sizes.tabIcon}
        viewBox="0 0 24 24"
        stroke={color}
        strokeWidth={focused ? 2.2 : 1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
        accessible={false}
      >
        {icons[name]}
      </Svg>
    );
  };
}
