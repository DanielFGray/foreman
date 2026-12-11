// A project's summary card as a retained nested view. herdr-app renders it
// apart from the floor, with a render budget of its own, and only when the floor
// pushes it props (`cardPropsOf`, `card-props.js`) or notifies it, so a floor
// render no longer builds every card.
//
// The class closes over the floor so a card's clicks and drags reach the
// floor's state; everything it draws comes from its props, never from floor
// state, because a change to that state would not re-render the card.
import { View } from "gpui-kit";
import { theme } from "herdr";

export const cardClass = (floor) =>
  class FloorCard extends View {
    init(props) {
      this.shown = props;
    }

    update(props) {
      this.shown = props;
    }

    render() {
      return floor.drawCard(theme(), this.shown);
    }
  };
