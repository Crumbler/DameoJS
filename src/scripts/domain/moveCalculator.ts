import { Move } from 'domain/move';
import { PieceInfo, Wall, WallCell } from 'domain/piece';
import { BoardInfo } from 'domain/board';
import { RVector2, Vector2 } from 'math/Vector2';

/**
 * A single possible jump of a king: the enemy it takes and the square the
 * king lands on, directly behind that enemy.
 */
interface KingJump {
  readonly enemy: PieceInfo;
  readonly landing: Vector2;
}

/**
 * One way a king's capture chain can continue after a jump. The king either
 * jumps straight ahead over the piece blocking its current line, or it turns
 * 90 degrees somewhere along that line and jumps perpendicular to it.
 */
interface KingContinuation extends KingJump {
  /**
   * The square where the king turns 90 degrees before jumping, or null when
   * it jumps straight ahead. Turning squares become waypoints of Move.path.
   */
  readonly corner: Vector2 | null;

  /** Direction of this jump. The king's next slide follows it. */
  readonly direction: RVector2;
}

/**
 * Move generation for Dameo.
 *
 * This class answers three questions about a single piece on a board:
 *
 * - calculateMoves:       its quiet (non-capturing) moves
 * - calculateAttackMoves: its capture chains
 * - hasAttackMoves:       whether it can capture at all
 *
 * Board conventions (see Board and Piece):
 *
 * - Squares are addressed as (x, y), with y = 0 at the top of the board.
 *   White marches towards y = 0, red towards y = 7.
 * - board.getCell() returns null for an empty square, WallCell for a square
 *   outside the board, and the PieceInfo on it otherwise.
 *
 * Rules implemented here:
 *
 * Quiet moves:
 *
 * - A pawn moves one square straight or diagonally forward. Dameo's "linear
 *   movement": it may instead jump over an unbroken line of friendly pawns
 *   standing in that direction and land on the first empty square behind
 *   them. Friendly kings, enemies and the edge of the board all block.
 * - A king moves like a chess queen: any number of empty squares along any
 *   of the eight straight or diagonal lines. Kings never jump pieces.
 *
 * Captures (all captures are orthogonal - along ranks and files only):
 *
 * - A pawn captures an orthogonally adjacent enemy by a short jump over it,
 *   landing on the square directly behind. Jumps chain in any orthogonal
 *   direction, and no enemy may be jumped twice in one chain.
 * - A king captures by a long jump: it slides along an orthogonal line over
 *   empty squares and jumps a single enemy, landing directly behind it.
 * - A capture chain must continue while any capture is available:
 *   - a pawn continues from wherever it landed;
 *   - a king may additionally keep sliding forward along the direction of
 *     its last jump and turn 90 degrees from any square it passes. It can
 *     never turn back - the square right behind it holds the piece it just
 *     captured. It may only end its chain when no further capture exists
 *     anywhere along the whole remainder of the line, and it may then stop
 *     on any square of that line, the landing square included.
 *
 * Move.path convention (the UI draws it as the piece's trajectory):
 *
 * - path[0] is the origin, the last point is the final destination.
 * - Pawn chains list every square the pawn lands on.
 * - King chains list only the squares where the king turns 90 degrees plus
 *   its final square. Straight segments between two path points may span
 *   several squares with a captured piece somewhere in between.
 * - The mover's origin square counts as empty during a capture chain (the
 *   piece has left it), so a chain may cross it or end on it.
 *
 * Turn-level rules such as "capturing is mandatory" and "play the longest
 * chain" live in Game, which drives this class through hasAttackMoves and
 * calculateAttackMoves.
 */
export class MoveCalculator {
  /**
   * The four orthogonal directions. All captures are orthogonal, and this
   * order decides the order in which moves are generated.
   */
  private static readonly cardinalDirections: ReadonlyArray<RVector2> = [
    new Vector2(0, 1),
    new Vector2(1, 0),
    new Vector2(0, -1),
    new Vector2(-1, 0),
  ];

  /**
   * All eight directions a king can quietly move in. The order decides the
   * order in which moves are generated: orthogonal first, then diagonal.
   */
  private static readonly allDirections: ReadonlyArray<RVector2> = [
    new Vector2(0, 1),
    new Vector2(1, 0),
    new Vector2(0, -1),
    new Vector2(-1, 0),
    new Vector2(-1, 1),
    new Vector2(1, 1),
    new Vector2(1, -1),
    new Vector2(-1, -1),
  ];

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /**
   * Calculates all quiet (non-capturing) moves of a piece.
   * @returns the moves, or null if the piece cannot move anywhere.
   */
  public static calculateMoves(
    board: BoardInfo,
    piece: PieceInfo,
  ): Move[] | null {
    const moves: Move[] = [];

    if (piece.isPromoted) {
      this.addKingMoves(board, moves, piece);
    } else {
      this.addPawnMoves(board, moves, piece);
    }

    return moves.length === 0 ? null : moves;
  }

  /**
   * Calculates all capture chains of a piece.
   * @returns the moves, or null if the piece cannot capture anything.
   */
  public static calculateAttackMoves(
    board: BoardInfo,
    piece: PieceInfo,
  ): Move[] | null {
    const moves: Move[] = [];

    if (piece.isPromoted) {
      this.addKingAttackMoves(board, moves, piece);
    } else {
      this.addPawnAttackMoves(board, moves, piece);
    }

    return moves.length === 0 ? null : moves;
  }

  /**
   * Checks whether the piece has at least one capture. Game uses this to
   * enforce that capturing is mandatory.
   */
  public static hasAttackMoves(board: BoardInfo, piece: PieceInfo): boolean {
    if (piece.isPromoted) {
      return this.cardinalDirections.some((direction) => {
        const jump = this.findKingJump(board, piece.pos, direction, piece, []);

        return jump !== null;
      });
    }

    return this.cardinalDirections.some((direction) => {
      const victim = board.getCell(this.step(piece.pos, direction));
      const landing = board.getCell(this.step(piece.pos, direction, 2));

      return this.isCapturable(victim, piece, []) &&
        this.isFreeForLanding(landing, piece);
    });
  }

  // -----------------------------------------------------------------------
  // Quiet moves
  // -----------------------------------------------------------------------

  /**
   * Adds the quiet moves of a pawn: one step into each of its three forward
   * directions - straight ahead, diagonally left and diagonally right.
   */
  private static addPawnMoves(
    board: BoardInfo,
    moves: Move[],
    piece: PieceInfo,
  ) {
    // White heads towards y = 0, red towards y = 7.
    const dy = piece.isWhite ? -1 : 1;

    for (let dx = -1; dx <= 1; ++dx) {
      const move = this.getPawnMoveInDirection(
        board,
        piece,
        new Vector2(dx, dy),
      );

      if (move !== null) {
        moves.push(move);
      }
    }
  }

  /**
   * Finds the quiet move of a pawn in a single forward direction.
   *
   * Dameo's linear movement: the pawn jumps over the unbroken line of
   * friendly pawns standing ahead in that direction - kings cannot be
   * jumped over - and lands on the first square behind them. That square
   * must be empty; anything else (an enemy, a friendly king or the edge of
   * the board) blocks the way.
   *
   * @returns the move, or null if the direction is blocked.
   */
  private static getPawnMoveInDirection(
    board: BoardInfo,
    piece: PieceInfo,
    direction: RVector2,
  ): Move | null {
    const origin = piece.pos.clone();

    let target = this.step(origin, direction);
    let cell = board.getCell(target);

    // Skip over the friendly pawns lined up ahead.
    while (this.isFriendlyPawn(cell, piece)) {
      target = this.step(target, direction);
      cell = board.getCell(target);
    }

    if (cell !== null) {
      return null;
    }

    return new Move([origin, target]);
  }

  /**
   * Adds the quiet moves of a king: every empty square it can reach along
   * each of the eight straight and diagonal lines.
   */
  private static addKingMoves(
    board: BoardInfo,
    moves: Move[],
    piece: PieceInfo,
  ) {
    const origin = piece.pos.clone();

    for (const direction of this.allDirections) {
      let target = this.step(origin, direction);

      while (board.getCell(target) === null) {
        moves.push(new Move([origin.clone(), target]));

        target = this.step(target, direction);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Pawn captures
  // -----------------------------------------------------------------------

  /**
   * Adds every capture chain of a pawn, found by depth-first search.
   */
  private static addPawnAttackMoves(
    board: BoardInfo,
    moves: Move[],
    piece: PieceInfo,
  ) {
    const origin = piece.pos.clone();

    this.findPawnAttacks(board, piece, origin, [origin], [], moves);
  }

  /**
   * Extends a pawn capture chain that has jumped over the pieces in
   * `captured` and now stands on `current`.
   *
   * The chain continues with a jump over any orthogonally adjacent enemy
   * that has not been jumped yet, provided the square directly behind it is
   * empty (the origin counts as empty - the pawn has left it). Once the
   * chain cannot grow any further it becomes a Move, unless it has not
   * captured anything at all yet.
   *
   * @param path     every landing square of the chain so far, origin first
   * @param captured every enemy jumped over so far, in jump order
   */
  private static findPawnAttacks(
    board: BoardInfo,
    mover: PieceInfo,
    current: RVector2,
    path: ReadonlyArray<RVector2>,
    captured: ReadonlyArray<PieceInfo>,
    moves: Move[],
  ) {
    let extended = false;

    for (const direction of this.cardinalDirections) {
      const victim = board.getCell(this.step(current, direction));
      const landing = this.step(current, direction, 2);

      if (!this.isCapturable(victim, mover, captured)) {
        continue;
      }

      if (!this.isFreeForLanding(board.getCell(landing), mover)) {
        continue;
      }

      extended = true;

      this.findPawnAttacks(
        board,
        mover,
        landing,
        [...path, landing],
        [...captured, victim],
        moves,
      );
    }

    if (extended) {
      return;
    }

    // The chain is finished. It only becomes a move if it captured at
    // least one piece - otherwise the piece simply cannot attack.
    if (captured.length > 0) {
      moves.push(new Move([...path], [...captured]));
    }
  }

  // -----------------------------------------------------------------------
  // King captures
  // -----------------------------------------------------------------------

  /**
   * Adds every capture chain of a king, found by depth-first search.
   */
  private static addKingAttackMoves(
    board: BoardInfo,
    moves: Move[],
    piece: PieceInfo,
  ) {
    const origin = piece.pos.clone();

    for (const direction of this.cardinalDirections) {
      const jump = this.findKingJump(board, origin, direction, piece, []);

      if (jump === null) {
        continue;
      }

      // The first jump always leads straight away from the origin, so the
      // path needs no waypoint for it - the landing square lies on the
      // line the king is now following.
      this.findKingAttacks(
        board,
        piece,
        jump.landing,
        direction,
        [origin],
        [jump.enemy],
        moves,
      );
    }
  }

  /**
   * Extends a king capture chain that has just jumped in `lastDirection`
   * and landed on `current`.
   *
   * After every jump the king may keep sliding forward along the jump
   * direction (never backwards - the piece it just captured is in the
   * way). From each square of that slide it can turn 90 degrees and jump
   * perpendicular to the line, and at the end of the slide it can jump
   * straight ahead over the piece blocking the line.
   *
   * If no such continuation exists anywhere along the slide, the chain is
   * finished and the king may stop on any square of the slide - capturing
   * is mandatory, so while a continuation exists it must be followed.
   *
   * @param path     the trajectory so far: origin and turning squares
   * @param captured every enemy jumped over so far, in jump order
   */
  private static findKingAttacks(
    board: BoardInfo,
    mover: PieceInfo,
    current: RVector2,
    lastDirection: RVector2,
    path: ReadonlyArray<RVector2>,
    captured: ReadonlyArray<PieceInfo>,
    moves: Move[],
  ) {
    // Every square the king can still advance along its last jump
    // direction, starting with the one it stands on.
    const slide = this.slideForward(board, current, lastDirection, mover);
    const lastSquare = slide[slide.length - 1];

    // Collect every way the chain can continue, in generation order.
    const continuations: KingContinuation[] = [];

    // Turn 90 degrees from any square of the slide and jump sideways.
    for (const square of slide) {
      for (const direction of this.cardinalDirections) {
        if (direction === lastDirection ||
          this.areOpposite(direction, lastDirection)) {
          continue;
        }

        const jump = this.findKingJump(
          board,
          square,
          direction,
          mover,
          captured,
        );

        if (jump !== null) {
          continuations.push({
            corner: square.clone(),
            enemy: jump.enemy,
            landing: jump.landing,
            direction,
          });
        }
      }
    }

    // Or jump straight ahead over the piece that blocks the slide.
    const blocker = board.getCell(this.step(lastSquare, lastDirection));
    const landingBehind = this.step(lastSquare, lastDirection, 2);

    if (this.isCapturable(blocker, mover, captured) &&
      this.isFreeForLanding(board.getCell(landingBehind), mover)) {
      continuations.push({
        corner: null,
        enemy: blocker,
        landing: landingBehind,
        direction: lastDirection,
      });
    }

    if (continuations.length === 0) {
      // Nothing left to capture anywhere along the slide: the king may
      // stop on any of its squares, the one it stands on included.
      for (const stop of slide) {
        moves.push(new Move([...path, stop], [...captured]));
      }

      return;
    }

    for (const continuation of continuations) {
      // A straight jump adds no waypoint: it lies on the segment between
      // the previous waypoint and wherever the king stops next.
      const nextPath =
        continuation.corner === null
          ? path
          : [...path, continuation.corner];

      this.findKingAttacks(
        board,
        mover,
        continuation.landing,
        continuation.direction,
        nextPath,
        [...captured, continuation.enemy],
        moves,
      );
    }
  }

  /**
   * Lists the squares of a king's forward slide, near to far: the square
   * it stands on plus every empty square along `direction` up to the first
   * blocker. The mover's own origin square counts as empty because the
   * king has left it, so a slide may cross it.
   */
  private static slideForward(
    board: BoardInfo,
    from: RVector2,
    direction: RVector2,
    mover: PieceInfo,
  ): Vector2[] {
    const squares: Vector2[] = [from.clone()];

    let next = this.step(squares[0], direction);

    while (this.isFreeForLanding(board.getCell(next), mover)) {
      squares.push(next);

      next = this.step(next, direction);
    }

    return squares;
  }

  /**
   * Looks for a single king jump along `direction`: slide over empty
   * squares, then jump over the first piece in the way - if it is an enemy
   * that this chain has not captured yet and the square directly behind it
   * is free.
   * @returns the jump, or null if there is none.
   */
  private static findKingJump(
    board: BoardInfo,
    from: RVector2,
    direction: RVector2,
    mover: PieceInfo,
    captured: ReadonlyArray<PieceInfo>,
  ): KingJump | null {
    let target = this.step(from, direction);

    while (this.isFreeForLanding(board.getCell(target), mover)) {
      target = this.step(target, direction);
    }

    // The first piece (or wall) that blocks the slide.
    const blocker = board.getCell(target);

    if (!this.isCapturable(blocker, mover, captured)) {
      return null;
    }

    const landing = this.step(target, direction);

    if (!this.isFreeForLanding(board.getCell(landing), mover)) {
      return null;
    }

    return { enemy: blocker, landing };
  }

  // -----------------------------------------------------------------------
  // Small helpers
  // -----------------------------------------------------------------------

  /**
   * @returns a new position `distance` squares away from `from` along
   * `direction`.
   */
  private static step(
    from: RVector2,
    direction: RVector2,
    distance = 1,
  ): Vector2 {
    return new Vector2(
      from.x + direction.x * distance,
      from.y + direction.y * distance,
    );
  }

  /** @returns whether two directions point exactly opposite ways. */
  private static areOpposite(a: RVector2, b: RVector2): boolean {
    return a.x === -b.x && a.y === -b.y;
  }

  /** @returns whether the cell holds a piece of the opposing color. */
  private static isEnemyOf(
    cell: PieceInfo | Wall | null,
    mover: PieceInfo,
  ): cell is PieceInfo {
    return cell !== null && cell !== WallCell && cell.isWhite !== mover.isWhite;
  }

  /**
   * @returns whether the piece in the cell can be jumped over: it must be
   * an enemy that this chain has not captured yet.
   */
  private static isCapturable(
    cell: PieceInfo | Wall | null,
    mover: PieceInfo,
    captured: ReadonlyArray<PieceInfo>,
  ): cell is PieceInfo {
    return this.isEnemyOf(cell, mover) && !captured.includes(cell);
  }

  /**
   * @returns whether a piece may land on the cell: it must be empty, or
   * hold the mover itself. During a capture chain the mover is still
   * standing on its origin square as far as the board is concerned, but it
   * has conceptually left it, so chains may cross or end on it.
   */
  private static isFreeForLanding(
    cell: PieceInfo | Wall | null,
    mover: PieceInfo,
  ): boolean {
    return cell === null || cell === mover;
  }

  /**
   * @returns whether the cell holds a plain pawn of the mover's color. Only
   * plain pawns may be jumped over in a linear move; kings block the way.
   */
  private static isFriendlyPawn(
    cell: PieceInfo | Wall | null,
    mover: PieceInfo,
  ): boolean {
    return (
      cell !== null &&
      cell !== WallCell &&
      cell.isWhite === mover.isWhite &&
      !cell.isPromoted
    );
  }
}
